//! App-owned offline ASR + VAD host (`LocalAsrHost`) backed by `sherpa-onnx` v2.0.3 on iOS.
//! Pairs Silero VAD (16 kHz PCM16LE speech segmentation) with SenseVoice int8 offline decoding
//! so `Hey LOOI` wake-up can drive any configured LLM + `LocalTtsRuntime` completely without
//! cloud realtime voice credentials.
use nsh_core::prelude::*;
use std::{
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};
use tokio::sync::Notify;

mod ffi;
mod pack;

use ffi::{OfflineAsrEngine, SileroVadEngine};
use pack::{
    AsrError, DownloadProgress, PACK_SENSE_VOICE_INT8, download_and_stage_pack, inspect_pack,
    remove_pack_dir, resolve_pack_for_load, update_progress,
};

#[derive(Clone, Debug, PartialEq, Eq, JsObject)]
pub struct LocalAsrFailure {
    pub stage: String,
    pub code: String,
    pub reason: String,
}

impl From<AsrError> for LocalAsrFailure {
    fn from(value: AsrError) -> Self {
        Self {
            stage: value.stage,
            code: value.code,
            reason: value.reason,
        }
    }
}

#[derive(Clone, Debug, PartialEq, JsObject)]
pub struct LocalAsrPackStatus {
    pub id: String,
    pub installed: bool,
    pub complete: bool,
    pub missing_files: Vec<String>,
    pub bytes_on_disk: f64,
}

#[derive(Clone, Debug, PartialEq, JsObject)]
pub struct LocalAsrDownloadStatus {
    pub active: bool,
    pub pack_id: String,
    pub stage: String,
    pub downloaded_bytes: f64,
    pub total_bytes: f64,
    pub error_code: String,
    pub error_reason: String,
}

#[derive(Clone, Debug, PartialEq, Eq, JsObject)]
pub struct LocalAsrOpResult {
    pub ok: bool,
    #[prop(skip_none)]
    pub failure: Option<LocalAsrFailure>,
}

#[derive(Clone, Debug, PartialEq, Eq, JsObject)]
pub struct LocalAsrModelStatus {
    pub loaded: bool,
    pub vad_ready: bool,
    pub recognizing: bool,
    pub pack_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, JsObject)]
pub struct LocalAsrLoadResult {
    pub ok: bool,
    pub pack_id: String,
    pub vad_ready: bool,
    #[prop(skip_none)]
    pub failure: Option<LocalAsrFailure>,
}

#[derive(Clone, Debug, PartialEq, Eq, JsObject)]
pub struct LocalAsrVadPollResult {
    pub ok: bool,
    pub speech_detected: bool,
    pub has_segment: bool,
    pub buffered_samples: u32,
    #[prop(skip_none)]
    pub failure: Option<LocalAsrFailure>,
}

#[derive(Clone, Debug, PartialEq, JsObject)]
pub struct LocalAsrTranscribeResult {
    pub ok: bool,
    pub text: String,
    pub lang: String,
    pub duration_ms: f64,
    pub decode_ms: f64,
    pub rtf: f64,
    #[prop(skip_none)]
    pub failure: Option<LocalAsrFailure>,
}

#[derive(Clone, Debug, Default)]
struct ModelSnapshot {
    loaded: bool,
    vad_ready: bool,
    pack_id: String,
}

struct RecognizingGuard(Arc<AtomicBool>);
impl Drop for RecognizingGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

struct InnerState {
    asr_dir: PathBuf,
    /// Serializes pack install/remove/load operations. Always acquired BEFORE `engine`.
    download_lock: Arc<tokio::sync::Mutex<()>>,
    /// Resident SenseVoice int8 recognizer. Held across `transcribe` so pack swaps/removals wait
    /// for in-flight inference to finish before touching ONNX files on disk.
    engine: Arc<tokio::sync::Mutex<Option<OfflineAsrEngine>>>,
    /// Resident Silero VAD instance. Always acquired AFTER `engine` (when both are locked).
    vad: Arc<Mutex<Option<SileroVadEngine>>>,
    /// Lightweight snapshot for non-blocking synchronous `model_status()`.
    snapshot: Arc<Mutex<ModelSnapshot>>,
    recognizing: Arc<AtomicBool>,
    cancel_download: Arc<AtomicBool>,
    cancel_download_notify: Arc<Notify>,
    progress: Arc<Mutex<DownloadProgress>>,
}

impl InnerState {
    fn new(asr_dir: PathBuf) -> Self {
        Self {
            asr_dir,
            download_lock: Arc::new(tokio::sync::Mutex::new(())),
            engine: Arc::new(tokio::sync::Mutex::new(None)),
            vad: Arc::new(Mutex::new(None)),
            snapshot: Arc::new(Mutex::new(ModelSnapshot::default())),
            recognizing: Arc::new(AtomicBool::new(false)),
            cancel_download: Arc::new(AtomicBool::new(false)),
            cancel_download_notify: Arc::new(Notify::new()),
            progress: Arc::new(Mutex::new(DownloadProgress::default())),
        }
    }

    fn set_snapshot(&self, loaded: bool, vad_ready: bool, pack_id: String) {
        let mut snap = self.snapshot.lock().unwrap_or_else(|e| e.into_inner());
        snap.loaded = loaded;
        snap.vad_ready = vad_ready;
        snap.pack_id = pack_id;
    }

    fn model_status(&self) -> LocalAsrModelStatus {
        let snap = self.snapshot.lock().unwrap_or_else(|e| e.into_inner());
        LocalAsrModelStatus {
            loaded: snap.loaded,
            vad_ready: snap.vad_ready,
            recognizing: self.recognizing.load(Ordering::Acquire),
            pack_id: snap.pack_id.clone(),
        }
    }

    fn download_status(&self) -> LocalAsrDownloadStatus {
        let guard = self.progress.lock().unwrap_or_else(|e| e.into_inner());
        LocalAsrDownloadStatus {
            active: guard.active,
            pack_id: guard.pack_id.clone(),
            stage: guard.stage.clone(),
            downloaded_bytes: guard.downloaded_bytes,
            total_bytes: guard.total_bytes,
            error_code: guard.error_code.clone(),
            error_reason: guard.error_reason.clone(),
        }
    }

    /// Take resident engine + VAD out of shared state and release C++ objects on a blocking thread.
    async fn unload_resident(&self) {
        let (old_engine, old_vad) = {
            let mut eng_guard = self.engine.lock().await;
            let mut vad_guard = self.vad.lock().unwrap_or_else(|e| e.into_inner());
            let old_engine = eng_guard.take();
            let old_vad = vad_guard.take();
            self.set_snapshot(false, false, String::new());
            (old_engine, old_vad)
        };
        if old_engine.is_some() || old_vad.is_some() {
            let _ = tokio::task::spawn_blocking(move || {
                drop(old_vad);
                drop(old_engine);
            })
            .await;
        }
    }
}

/// App-owned iOS offline ASR + VAD host backed by `sherpa-onnx` v2.0.3 (SenseVoice int8 + Silero VAD).
#[class]
pub struct LocalAsrHost {
    inner: Arc<InnerState>,
}

impl Drop for LocalAsrHost {
    fn drop(&mut self) {
        self.inner.cancel_download.store(true, Ordering::Release);
        self.inner.cancel_download_notify.notify_waiters();
    }
}

#[class]
impl LocalAsrHost {
    /// Construct an idle local ASR/VAD host rooted inside App private `data_dir/asr`.
    pub fn new(sys: System) -> Result<Self, String> {
        let data = sys
            .data_dir
            .as_ref()
            .ok_or("Private app storage unavailable")?;
        for write in [true, false] {
            sys.access
                .authorize_file_with_paths(data, data, &sys.paths, write)
                .map_err(|_| "Local ASR model storage access denied")?;
        }
        Ok(Self {
            inner: Arc::new(InnerState::new(data.join("asr"))),
        })
    }

    /// True on iOS builds where `sherpa-onnx` v2.0.3 static archives are linked.
    pub fn supported(&self) -> bool {
        cfg!(target_os = "ios")
    }

    /// Private directory storing downloaded ASR + VAD packs (`<data_dir>/asr`).
    pub fn storage_dir(&self) -> String {
        self.inner.asr_dir.to_string_lossy().into_owned()
    }

    /// Inspect on-disk completeness of the `sense-voice-int8` + `silero_vad.onnx` pack.
    pub fn pack_status(&self) -> LocalAsrPackStatus {
        let disk = inspect_pack(&self.inner.asr_dir);
        LocalAsrPackStatus {
            id: disk.id,
            installed: disk.installed,
            complete: disk.complete,
            missing_files: disk.missing_files,
            bytes_on_disk: disk.bytes_on_disk,
        }
    }

    /// Poll active download/extraction progress without blocking JS.
    pub fn download_status(&self) -> LocalAsrDownloadStatus {
        self.inner.download_status()
    }

    /// Request immediate cancellation of an in-flight download or extraction.
    pub fn cancel_download(&self) {
        self.inner.cancel_download.store(true, Ordering::Release);
        self.inner.cancel_download_notify.notify_waiters();
    }

    /// Download, SHA256-verify, and atomically install SenseVoice int8 + Silero VAD.
    pub async fn install_pack(
        this: Instance<Self>,
        asr_url: String,
        asr_sha256: Option<String>,
        vad_url: String,
        vad_sha256: Option<String>,
    ) -> LocalAsrOpResult {
        let inner = this.with(|host| host.inner.clone());
        let Ok(download_guard) = inner.download_lock.clone().try_lock_owned() else {
            return LocalAsrOpResult {
                ok: false,
                failure: Some(LocalAsrFailure {
                    stage: "local_asr.pack.download".to_owned(),
                    code: "ERR_LOCAL_ASR_DOWNLOAD_BUSY".to_owned(),
                    reason: "Another ASR model pack operation is already in progress".to_owned(),
                }),
            };
        };

        // Reset cancellation flag synchronously before spawning the background task so an
        // immediate cancelDownload() right after installPack() is never overwritten.
        inner.cancel_download.store(false, Ordering::Release);

        let result = background(async move {
            let _guard = download_guard;
            let staged_res = download_and_stage_pack(
                inner.asr_dir.clone(),
                asr_url,
                asr_sha256,
                vad_url,
                vad_sha256,
                inner.cancel_download.clone(),
                inner.cancel_download_notify.clone(),
                inner.progress.clone(),
            )
            .await;

            let commit_res = match staged_res {
                Ok(staged) => {
                    if inner.cancel_download.load(Ordering::Acquire) {
                        Err(AsrError::new(
                            "local_asr.pack.install",
                            "ERR_LOCAL_ASR_CANCELLED",
                            "ASR model pack installation cancelled",
                        ))
                    } else {
                        // Wait for any in-flight decode and unload resident engine & VAD before
                        // swapping ONNX files on disk.
                        inner.unload_resident().await;
                        tokio::task::spawn_blocking(move || staged.commit())
                            .await
                            .map_err(|error| {
                                AsrError::new(
                                    "local_asr.pack.install",
                                    "ERR_LOCAL_ASR_WORKER_JOIN",
                                    format!("ASR commit task panicked or aborted: {error}"),
                                )
                            })?
                    }
                }
                Err(err) => Err(err),
            };

            match commit_res {
                Ok(()) => {
                    update_progress(&inner.progress, |p| {
                        p.active = false;
                        p.stage = "ready".to_owned();
                        p.error_code.clear();
                        p.error_reason.clear();
                    });
                    Ok(())
                }
                Err(err) => {
                    update_progress(&inner.progress, |p| {
                        p.active = false;
                        p.pack_id = PACK_SENSE_VOICE_INT8.to_owned();
                        p.stage = if err.code == "ERR_LOCAL_ASR_CANCELLED" {
                            "cancelled".to_owned()
                        } else {
                            "error".to_owned()
                        };
                        p.error_code = err.code.clone();
                        p.error_reason = err.reason.clone();
                    });
                    Err(err)
                }
            }
        })
        .await;

        match result {
            Ok(Ok(())) => LocalAsrOpResult {
                ok: true,
                failure: None,
            },
            Ok(Err(err)) => LocalAsrOpResult {
                ok: false,
                failure: Some(err.into()),
            },
            Err(join_err) => LocalAsrOpResult {
                ok: false,
                failure: Some(LocalAsrFailure {
                    stage: "local_asr.pack.download".to_owned(),
                    code: "ERR_LOCAL_ASR_WORKER_JOIN".to_owned(),
                    reason: format!("ASR install task aborted: {join_err}"),
                }),
            },
        }
    }

    /// Unload resident ASR/VAD models and delete on-disk files.
    pub async fn remove_pack(this: Instance<Self>) -> LocalAsrOpResult {
        let inner = this.with(|host| host.inner.clone());
        let Ok(download_guard) = inner.download_lock.clone().try_lock_owned() else {
            return LocalAsrOpResult {
                ok: false,
                failure: Some(LocalAsrFailure {
                    stage: "local_asr.pack.remove".to_owned(),
                    code: "ERR_LOCAL_ASR_DOWNLOAD_BUSY".to_owned(),
                    reason: "Cannot remove ASR pack while an installation is active".to_owned(),
                }),
            };
        };

        let result = background(async move {
            let _guard = download_guard;
            inner.unload_resident().await;
            let dir = inner.asr_dir.clone();
            tokio::task::spawn_blocking(move || remove_pack_dir(&dir))
                .await
                .map_err(|error| {
                    AsrError::new(
                        "local_asr.pack.remove",
                        "ERR_LOCAL_ASR_WORKER_JOIN",
                        format!("ASR removal task failed: {error}"),
                    )
                })?
        })
        .await;

        match result {
            Ok(Ok(())) => LocalAsrOpResult {
                ok: true,
                failure: None,
            },
            Ok(Err(err)) => LocalAsrOpResult {
                ok: false,
                failure: Some(err.into()),
            },
            Err(join_err) => LocalAsrOpResult {
                ok: false,
                failure: Some(LocalAsrFailure {
                    stage: "local_asr.pack.remove".to_owned(),
                    code: "ERR_LOCAL_ASR_WORKER_JOIN".to_owned(),
                    reason: format!("ASR removal task aborted: {join_err}"),
                }),
            },
        }
    }

    /// Snapshot of currently loaded ASR recognizer and Silero VAD state (never blocks on inference).
    pub fn model_status(&self) -> LocalAsrModelStatus {
        self.inner.model_status()
    }

    /// Load SenseVoice int8 + Silero VAD into memory (idempotent if already loaded).
    pub async fn load_model(this: Instance<Self>) -> LocalAsrLoadResult {
        let inner = this.with(|host| host.inner.clone());
        if !cfg!(target_os = "ios") {
            return LocalAsrLoadResult {
                ok: false,
                pack_id: PACK_SENSE_VOICE_INT8.to_owned(),
                vad_ready: false,
                failure: Some(LocalAsrFailure {
                    stage: "local_asr.load".to_owned(),
                    code: "ERR_LOCAL_ASR_UNSUPPORTED_HOST".to_owned(),
                    reason: "Local offline ASR/VAD via sherpa-onnx is currently supported on iOS hosts only"
                        .to_owned(),
                }),
            };
        }

        let result = background(async move {
            let _download_guard = inner.download_lock.lock().await;
            {
                let eng = inner.engine.lock().await;
                let vad = inner.vad.lock().unwrap_or_else(|e| e.into_inner());
                if eng.is_some() && vad.is_some() {
                    return Ok::<(), AsrError>(());
                }
            }
            let resolved = resolve_pack_for_load(&inner.asr_dir)?;
            let (engine, vad) = tokio::task::spawn_blocking(
                move || -> Result<(OfflineAsrEngine, SileroVadEngine), AsrError> {
                    let vad = SileroVadEngine::load(&resolved.silero_vad)?;
                    let engine = OfflineAsrEngine::load(&resolved)?;
                    Ok((engine, vad))
                },
            )
            .await
            .map_err(|error| {
                AsrError::new(
                    "local_asr.load",
                    "ERR_LOCAL_ASR_WORKER_JOIN",
                    format!("ASR model load task panicked or aborted: {error}"),
                )
            })??;

            let (old_engine, old_vad) = {
                let mut eng_guard = inner.engine.lock().await;
                let mut vad_guard = inner.vad.lock().unwrap_or_else(|e| e.into_inner());
                let pack_id = engine.pack_id.clone();
                let old_engine = eng_guard.replace(engine);
                let old_vad = vad_guard.replace(vad);
                inner.set_snapshot(true, true, pack_id);
                (old_engine, old_vad)
            };
            if old_engine.is_some() || old_vad.is_some() {
                let _ = tokio::task::spawn_blocking(move || {
                    drop(old_vad);
                    drop(old_engine);
                })
                .await;
            }
            Ok(())
        })
        .await;

        match result {
            Ok(Ok(())) => LocalAsrLoadResult {
                ok: true,
                pack_id: PACK_SENSE_VOICE_INT8.to_owned(),
                vad_ready: true,
                failure: None,
            },
            Ok(Err(err)) => LocalAsrLoadResult {
                ok: false,
                pack_id: PACK_SENSE_VOICE_INT8.to_owned(),
                vad_ready: false,
                failure: Some(err.into()),
            },
            Err(join_err) => LocalAsrLoadResult {
                ok: false,
                pack_id: PACK_SENSE_VOICE_INT8.to_owned(),
                vad_ready: false,
                failure: Some(LocalAsrFailure {
                    stage: "local_asr.load".to_owned(),
                    code: "ERR_LOCAL_ASR_WORKER_JOIN".to_owned(),
                    reason: format!("ASR model load task aborted: {join_err}"),
                }),
            },
        }
    }

    /// Release resident SenseVoice + Silero VAD memory (does not wait on active downloads).
    pub async fn unload_model(this: Instance<Self>) -> LocalAsrModelStatus {
        let inner = this.with(|host| host.inner.clone());
        let fallback_inner = inner.clone();
        background(async move {
            inner.unload_resident().await;
            inner.model_status()
        })
        .await
        .unwrap_or_else(|_| fallback_inner.model_status())
    }

    /// Reset Silero VAD internal buffers before starting a fresh listening turn.
    pub fn reset_vad(&self) {
        let mut vad = self.inner.vad.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(engine) = vad.as_mut() {
            engine.reset();
        }
    }

    /// Feed 16 kHz mono PCM16LE bytes from `VoiceAudio.takeCapture()` into Silero VAD.
    pub fn feed_audio(&self, pcm16k: Vec<u8>) -> LocalAsrVadPollResult {
        if !cfg!(target_os = "ios") {
            return LocalAsrVadPollResult {
                ok: false,
                speech_detected: false,
                has_segment: false,
                buffered_samples: 0,
                failure: Some(LocalAsrFailure {
                    stage: "local_asr.vad".to_owned(),
                    code: "ERR_LOCAL_ASR_UNSUPPORTED_HOST".to_owned(),
                    reason: "Local offline ASR/VAD via sherpa-onnx is currently supported on iOS hosts only"
                        .to_owned(),
                }),
            };
        }
        let mut vad_guard = self.inner.vad.lock().unwrap_or_else(|e| e.into_inner());
        let Some(vad) = vad_guard.as_mut() else {
            return LocalAsrVadPollResult {
                ok: false,
                speech_detected: false,
                has_segment: false,
                buffered_samples: 0,
                failure: Some(LocalAsrFailure {
                    stage: "local_asr.vad".to_owned(),
                    code: "ERR_LOCAL_ASR_NOT_LOADED".to_owned(),
                    reason: "Local ASR/VAD model is not loaded".to_owned(),
                }),
            };
        };
        let poll = vad.feed_pcm16(&pcm16k);
        LocalAsrVadPollResult {
            ok: true,
            speech_detected: poll.speech_detected,
            has_segment: poll.has_segment,
            buffered_samples: poll.buffered_samples.min(u32::MAX as usize) as u32,
            failure: None,
        }
    }

    /// Pop the next completed VAD speech segment (or flush tail audio) and decode with SenseVoice int8.
    pub async fn flush_and_transcribe(
        this: Instance<Self>,
        flush: Option<bool>,
        language: Option<String>,
    ) -> LocalAsrTranscribeResult {
        let inner = this.with(|host| host.inner.clone());
        if !cfg!(target_os = "ios") {
            return LocalAsrTranscribeResult {
                ok: false,
                text: String::new(),
                lang: String::new(),
                duration_ms: 0.0,
                decode_ms: 0.0,
                rtf: 0.0,
                failure: Some(LocalAsrFailure {
                    stage: "local_asr.transcribe".to_owned(),
                    code: "ERR_LOCAL_ASR_UNSUPPORTED_HOST".to_owned(),
                    reason: "Local offline ASR/VAD via sherpa-onnx is currently supported on iOS hosts only"
                        .to_owned(),
                }),
            };
        }

        let flush_tail = flush.unwrap_or(false);
        let result = background(async move {
            // Acquire engine lock + recognizing flag BEFORE popping any VAD segment so a busy
            // error never drops captured user speech.
            let Ok(engine_guard) = inner.engine.clone().try_lock_owned() else {
                return Err(AsrError::new(
                    "local_asr.transcribe",
                    "ERR_LOCAL_ASR_BUSY",
                    "Local ASR engine is busy with another operation",
                ));
            };
            if engine_guard.is_none() {
                return Err(AsrError::new(
                    "local_asr.transcribe",
                    "ERR_LOCAL_ASR_NOT_LOADED",
                    "Local ASR model is not loaded",
                ));
            }

            if inner
                .recognizing
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                .is_err()
            {
                return Err(AsrError::new(
                    "local_asr.transcribe",
                    "ERR_LOCAL_ASR_BUSY",
                    "Another ASR transcription is already running",
                ));
            }
            let _rec_guard = RecognizingGuard(inner.recognizing.clone());

            let samples = {
                let mut vad_guard = inner.vad.lock().unwrap_or_else(|e| e.into_inner());
                let Some(vad) = vad_guard.as_mut() else {
                    return Err(AsrError::new(
                        "local_asr.transcribe",
                        "ERR_LOCAL_ASR_NOT_LOADED",
                        "Local Silero VAD is not loaded",
                    ));
                };
                vad.take_segment(flush_tail)
            };

            if samples.is_empty() {
                return Ok(ffi::TranscribedSpeech::default());
            }

            // Hold `engine_guard` across blocking decode so install/remove/unload wait cleanly.
            tokio::task::spawn_blocking(move || {
                let engine = engine_guard.as_ref().ok_or_else(|| {
                    AsrError::new(
                        "local_asr.transcribe",
                        "ERR_LOCAL_ASR_NOT_LOADED",
                        "Local ASR model is not loaded",
                    )
                })?;
                engine.transcribe(&samples, language.as_deref())
            })
            .await
            .map_err(|error| {
                AsrError::new(
                    "local_asr.transcribe",
                    "ERR_LOCAL_ASR_WORKER_JOIN",
                    format!("ASR transcription task panicked or aborted: {error}"),
                )
            })?
        })
        .await;

        match result {
            Ok(Ok(speech)) => LocalAsrTranscribeResult {
                ok: true,
                text: speech.text,
                lang: speech.lang,
                duration_ms: speech.duration_ms,
                decode_ms: speech.decode_ms,
                rtf: speech.rtf,
                failure: None,
            },
            Ok(Err(err)) => LocalAsrTranscribeResult {
                ok: false,
                text: String::new(),
                lang: String::new(),
                duration_ms: 0.0,
                decode_ms: 0.0,
                rtf: 0.0,
                failure: Some(err.into()),
            },
            Err(join_err) => LocalAsrTranscribeResult {
                ok: false,
                text: String::new(),
                lang: String::new(),
                duration_ms: 0.0,
                decode_ms: 0.0,
                rtf: 0.0,
                failure: Some(LocalAsrFailure {
                    stage: "local_asr.transcribe".to_owned(),
                    code: "ERR_LOCAL_ASR_WORKER_JOIN".to_owned(),
                    reason: format!("ASR transcription task aborted: {join_err}"),
                }),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bzip2::{Compression, write::BzEncoder};
    use std::{fs, io::Write};
    use tar::{Builder, Header};

    fn make_tar_bz2(entries: &[(&str, &[u8])], multi_stream: bool) -> Vec<u8> {
        let mut tar_bytes = Vec::new();
        {
            let mut builder = Builder::new(&mut tar_bytes);
            for (name, data) in entries {
                let mut header = Header::new_gnu();
                header.set_size(data.len() as u64);
                header.set_mode(0o644);
                header.set_cksum();
                builder.append_data(&mut header, *name, *data).unwrap();
            }
            builder.finish().unwrap();
        }
        if !multi_stream {
            let mut enc = BzEncoder::new(Vec::new(), Compression::fast());
            enc.write_all(&tar_bytes).unwrap();
            return enc.finish().unwrap();
        }
        let split = tar_bytes.len() / 2;
        let mut out = Vec::new();
        for part in [&tar_bytes[..split], &tar_bytes[split..]] {
            let mut enc = BzEncoder::new(Vec::new(), Compression::fast());
            enc.write_all(part).unwrap();
            out.extend_from_slice(&enc.finish().unwrap());
        }
        out
    }

    #[test]
    fn stages_multistream_sense_voice_and_silero_vad_atomically() {
        let dir = tempfile::tempdir().unwrap();
        let archive_path = dir.path().join("sv.tar.bz2");
        let vad_path = dir.path().join("silero_vad.onnx");
        let bytes = make_tar_bz2(
            &[
                (
                    "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09/model.int8.onnx",
                    b"fake-onnx",
                ),
                (
                    "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09/tokens.txt",
                    b"0 <blank>\n",
                ),
            ],
            true,
        );
        fs::write(&archive_path, bytes).unwrap();
        fs::write(&vad_path, b"fake-vad").unwrap();

        let asr_dir = dir.path().join("asr");
        let cancel = AtomicBool::new(false);
        pack::stage_asr_pack_from_files(&archive_path, &vad_path, &asr_dir, &cancel)
            .unwrap()
            .commit()
            .unwrap();

        let status = inspect_pack(&asr_dir);
        assert!(status.installed);
        assert!(status.complete);
        assert!(status.missing_files.is_empty());
        assert!(status.bytes_on_disk > 0.0);

        let resolved = resolve_pack_for_load(&asr_dir).unwrap();
        assert!(resolved.model.is_file());
        assert!(resolved.tokens.is_file());
        assert!(resolved.silero_vad.is_file());
    }

    #[test]
    fn rejects_path_traversal_and_incomplete_asr_archive() {
        let dir = tempfile::tempdir().unwrap();
        let vad_path = dir.path().join("silero_vad.onnx");
        fs::write(&vad_path, b"fake-vad").unwrap();

        // Incomplete archive (missing tokens.txt)
        let bad_archive = dir.path().join("incomplete.tar.bz2");
        fs::write(
            &bad_archive,
            make_tar_bz2(&[("model.int8.onnx", b"only-model")], false),
        )
        .unwrap();
        let asr_dir = dir.path().join("asr");
        let cancel = AtomicBool::new(false);
        let err = pack::stage_asr_pack_from_files(&bad_archive, &vad_path, &asr_dir, &cancel)
            .err()
            .unwrap();
        assert_eq!(err.code, "ERR_LOCAL_ASR_INCOMPLETE_PACK");

        // Path traversal entry
        let traversal_archive = dir.path().join("traversal.tar.bz2");
        let mut tar_bytes = Vec::new();
        {
            let mut builder = Builder::new(&mut tar_bytes);
            let data = b"evil";
            let mut header = Header::new_gnu();
            header.set_size(data.len() as u64);
            header.set_mode(0o644);
            header.set_path("../escape.onnx").ok();
            let raw = header.as_old_mut();
            let path = b"../escape.onnx";
            raw.name[..path.len()].copy_from_slice(path);
            header.set_cksum();
            builder.append(&header, &data[..]).unwrap();
            builder.finish().unwrap();
        }
        let mut enc = BzEncoder::new(Vec::new(), Compression::fast());
        enc.write_all(&tar_bytes).unwrap();
        fs::write(&traversal_archive, enc.finish().unwrap()).unwrap();
        let err = pack::stage_asr_pack_from_files(&traversal_archive, &vad_path, &asr_dir, &cancel)
            .err()
            .unwrap();
        assert_eq!(err.code, "ERR_LOCAL_ASR_ARCHIVE_TRAVERSAL");
    }

    #[test]
    fn normalizes_pcm16le_and_sense_voice_lang_tags() {
        let pcm = [0x00u8, 0x00, 0x00, 0x40, 0x00, 0x80];
        let samples = ffi::pcm16le_to_f32(&pcm);
        assert_eq!(samples.len(), 3);
        assert!((samples[0] - 0.0).abs() < 1e-6);
        assert!((samples[1] - 0.5).abs() < 1e-6);
        assert!((samples[2] - (-1.0)).abs() < 1e-6);

        assert_eq!(ffi::normalize_sense_voice_lang("<|zh|>"), "zh");
        assert_eq!(ffi::normalize_sense_voice_lang(" <|EN|> "), "en");
        assert_eq!(ffi::normalize_sense_voice_lang("ja"), "ja");
        assert_eq!(ffi::normalize_sense_voice_lang(""), "");
    }

    #[test]
    fn race_cancel_aborts_stalled_future_immediately() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let cancel = Arc::new(AtomicBool::new(false));
            let notify = Arc::new(Notify::new());
            let c2 = cancel.clone();
            let n2 = notify.clone();
            tokio::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                c2.store(true, Ordering::Release);
                n2.notify_waiters();
            });
            let err = pack::race_cancel(std::future::pending::<()>(), &cancel, &notify)
                .await
                .unwrap_err();
            assert_eq!(err.code, "ERR_LOCAL_ASR_CANCELLED");
        });
    }

    #[test]
    fn unload_resident_does_not_deadlock_and_updates_snapshot() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let inner = InnerState::new(dir.path().join("asr"));
            inner.set_snapshot(true, true, PACK_SENSE_VOICE_INT8.to_owned());
            assert!(inner.model_status().loaded);
            assert!(inner.model_status().vad_ready);

            // Must complete cleanly without deadlocking even while download_lock is held.
            let _download_guard = inner.download_lock.lock().await;
            inner.unload_resident().await;
            let status = inner.model_status();
            assert!(!status.loaded);
            assert!(!status.vad_ready);
            assert!(status.pack_id.is_empty());
        });
    }

    #[cfg(not(target_os = "ios"))]
    #[test]
    fn non_ios_stub_reports_structured_unsupported_host() {
        let dir = tempfile::tempdir().unwrap();
        let resolved = pack::ResolvedAsrPack {
            id: PACK_SENSE_VOICE_INT8.to_owned(),
            model: dir.path().join("model.int8.onnx"),
            tokens: dir.path().join("tokens.txt"),
            silero_vad: dir.path().join("silero_vad.onnx"),
        };
        let err = OfflineAsrEngine::load(&resolved).err().unwrap();
        assert_eq!(err.code, "ERR_LOCAL_ASR_UNSUPPORTED_HOST");
        let err = SileroVadEngine::load(&resolved.silero_vad).err().unwrap();
        assert_eq!(err.code, "ERR_LOCAL_ASR_UNSUPPORTED_HOST");
    }
}
