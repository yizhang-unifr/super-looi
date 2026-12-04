//! `sherpa-onnx` v2.0.3 Silero VAD + SenseVoice offline ASR C-API bindings (iOS)
//! and structured non-iOS stub.

#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub const ASR_SAMPLE_RATE: i32 = 16_000;
/// Cap any single spoken utterance to 30 seconds at 16 kHz to bound memory.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub const MAX_UTTERANCE_SAMPLES: usize = 16_000 * 30;
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub const SILERO_WINDOW_SAMPLES: usize = 512;

#[derive(Clone, Debug, Default)]
pub struct VadPoll {
    pub speech_detected: bool,
    pub has_segment: bool,
    pub buffered_samples: usize,
}

#[derive(Clone, Debug, Default)]
pub struct TranscribedSpeech {
    pub text: String,
    pub lang: String,
    pub duration_ms: f64,
    pub decode_ms: f64,
    pub rtf: f64,
}

/// Convert little-endian mono PCM16 bytes into normalized `[-1.0, 1.0]` f32 samples.
#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub fn pcm16le_to_f32(bytes: &[u8]) -> Vec<f32> {
    let count = bytes.len() / 2;
    let mut out = Vec::with_capacity(count);
    for chunk in bytes.chunks_exact(2) {
        let sample = i16::from_le_bytes([chunk[0], chunk[1]]);
        out.push((sample as f32) / 32768.0);
    }
    out
}

/// Normalize SenseVoice language tags like `<|zh|>` or `<|en|>` into plain ISO-ish codes.
#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub fn normalize_sense_voice_lang(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(inner) = trimmed
        .strip_prefix("<|")
        .and_then(|rest| rest.strip_suffix("|>"))
    {
        return inner.trim().to_ascii_lowercase();
    }
    trimmed.to_ascii_lowercase()
}

#[cfg(target_os = "ios")]
mod ios {
    use super::{
        super::pack::{AsrError, ResolvedAsrPack},
        ASR_SAMPLE_RATE, MAX_UTTERANCE_SAMPLES, SILERO_WINDOW_SAMPLES, TranscribedSpeech, VadPoll,
        normalize_sense_voice_lang, pcm16le_to_f32,
    };
    use std::{
        ffi::{CStr, CString, c_char, c_void},
        mem,
        path::Path,
        slice,
        time::Instant,
    };

    #[repr(C)]
    struct SherpaOnnxFeatureConfig {
        sample_rate: i32,
        feature_dim: i32,
    }

    #[repr(C)]
    struct SherpaOnnxOfflineCtcFstDecoderConfig {
        graph: *const c_char,
        max_active: i32,
    }

    #[repr(C)]
    struct SherpaOnnxHomophoneReplacerConfig {
        dict_dir: *const c_char,
        lexicon: *const c_char,
        rule_fsts: *const c_char,
    }

    #[repr(C)]
    struct SherpaOnnxOfflineTransducerModelConfig {
        encoder: *const c_char,
        decoder: *const c_char,
        joiner: *const c_char,
    }

    #[repr(C)]
    struct SherpaOnnxOfflineParaformerModelConfig {
        model: *const c_char,
    }

    #[repr(C)]
    struct SherpaOnnxOfflineNemoEncDecCtcModelConfig {
        model: *const c_char,
    }

    #[repr(C)]
    struct SherpaOnnxOfflineWhisperModelConfig {
        encoder: *const c_char,
        decoder: *const c_char,
        language: *const c_char,
        task: *const c_char,
        tail_paddings: i32,
        enable_token_timestamps: i32,
        enable_segment_timestamps: i32,
    }

    #[repr(C)]
    struct SherpaOnnxOfflineTdnnModelConfig {
        model: *const c_char,
    }

    #[repr(C)]
    struct SherpaOnnxOfflineLMConfig {
        model: *const c_char,
        scale: f32,
    }

    #[repr(C)]
    struct SherpaOnnxOfflineSenseVoiceModelConfig {
        model: *const c_char,
        language: *const c_char,
        use_itn: i32,
    }

    #[repr(C)]
    struct SherpaOnnxOfflineMoonshineModelConfig {
        preprocessor: *const c_char,
        encoder: *const c_char,
        uncached_decoder: *const c_char,
        cached_decoder: *const c_char,
        merged_decoder: *const c_char,
    }

    #[repr(C)]
    struct SherpaOnnxOfflineFireRedAsrModelConfig {
        encoder: *const c_char,
        decoder: *const c_char,
    }

    #[repr(C)]
    struct SherpaOnnxOfflineDolphinModelConfig {
        model: *const c_char,
    }

    #[repr(C)]
    struct SherpaOnnxOfflineZipformerCtcModelConfig {
        model: *const c_char,
    }

    #[repr(C)]
    struct SherpaOnnxOfflineCanaryModelConfig {
        encoder: *const c_char,
        decoder: *const c_char,
        src_lang: *const c_char,
        tgt_lang: *const c_char,
        use_pnc: i32,
    }

    #[repr(C)]
    struct SherpaOnnxOfflineWenetCtcModelConfig {
        model: *const c_char,
    }

    #[repr(C)]
    struct SherpaOnnxOfflineOmnilingualAsrCtcModelConfig {
        model: *const c_char,
    }

    #[repr(C)]
    struct SherpaOnnxOfflineMedAsrCtcModelConfig {
        model: *const c_char,
    }

    #[repr(C)]
    struct SherpaOnnxOfflineFunASRNanoModelConfig {
        encoder_adaptor: *const c_char,
        llm: *const c_char,
        embedding: *const c_char,
        tokenizer: *const c_char,
        system_prompt: *const c_char,
        user_prompt: *const c_char,
        max_new_tokens: i32,
        temperature: f32,
        top_p: f32,
        seed: i32,
        language: *const c_char,
        itn: i32,
        hotwords: *const c_char,
    }

    #[repr(C)]
    struct SherpaOnnxOfflineFireRedAsrCtcModelConfig {
        model: *const c_char,
    }

    #[repr(C)]
    struct SherpaOnnxOfflineQwen3ASRModelConfig {
        conv_frontend: *const c_char,
        encoder: *const c_char,
        decoder: *const c_char,
        tokenizer: *const c_char,
        max_total_len: i32,
        max_new_tokens: i32,
        temperature: f32,
        top_p: f32,
        seed: i32,
        hotwords: *const c_char,
    }

    #[repr(C)]
    struct SherpaOnnxOfflineCohereTranscribeModelConfig {
        encoder: *const c_char,
        decoder: *const c_char,
        language: *const c_char,
        use_punct: i32,
        use_itn: i32,
    }

    #[repr(C)]
    struct SherpaOnnxOfflineModelConfig {
        transducer: SherpaOnnxOfflineTransducerModelConfig,
        paraformer: SherpaOnnxOfflineParaformerModelConfig,
        nemo_ctc: SherpaOnnxOfflineNemoEncDecCtcModelConfig,
        whisper: SherpaOnnxOfflineWhisperModelConfig,
        tdnn: SherpaOnnxOfflineTdnnModelConfig,
        tokens: *const c_char,
        num_threads: i32,
        debug: i32,
        provider: *const c_char,
        model_type: *const c_char,
        modeling_unit: *const c_char,
        bpe_vocab: *const c_char,
        telespeech_ctc: *const c_char,
        sense_voice: SherpaOnnxOfflineSenseVoiceModelConfig,
        moonshine: SherpaOnnxOfflineMoonshineModelConfig,
        fire_red_asr: SherpaOnnxOfflineFireRedAsrModelConfig,
        dolphin: SherpaOnnxOfflineDolphinModelConfig,
        zipformer_ctc: SherpaOnnxOfflineZipformerCtcModelConfig,
        canary: SherpaOnnxOfflineCanaryModelConfig,
        wenet_ctc: SherpaOnnxOfflineWenetCtcModelConfig,
        omnilingual: SherpaOnnxOfflineOmnilingualAsrCtcModelConfig,
        medasr: SherpaOnnxOfflineMedAsrCtcModelConfig,
        funasr_nano: SherpaOnnxOfflineFunASRNanoModelConfig,
        fire_red_asr_ctc: SherpaOnnxOfflineFireRedAsrCtcModelConfig,
        qwen3_asr: SherpaOnnxOfflineQwen3ASRModelConfig,
        cohere_transcribe: SherpaOnnxOfflineCohereTranscribeModelConfig,
    }

    #[repr(C)]
    struct SherpaOnnxOfflineRecognizerConfig {
        feat_config: SherpaOnnxFeatureConfig,
        model_config: SherpaOnnxOfflineModelConfig,
        lm_config: SherpaOnnxOfflineLMConfig,
        decoding_method: *const c_char,
        max_active_paths: i32,
        hotwords_file: *const c_char,
        hotwords_score: f32,
        rule_fsts: *const c_char,
        rule_fars: *const c_char,
        blank_penalty: f32,
        hr: SherpaOnnxHomophoneReplacerConfig,
        ctc_fst_decoder_config: SherpaOnnxOfflineCtcFstDecoderConfig,
    }

    #[repr(C)]
    struct SherpaOnnxOfflineRecognizerResult {
        text: *const c_char,
        timestamps: *mut f32,
        count: i32,
        tokens: *const c_char,
        tokens_arr: *const *const c_char,
        json: *const c_char,
        lang: *const c_char,
        emotion: *const c_char,
        event: *const c_char,
        durations: *mut f32,
        ys_log_probs: *mut f32,
        segment_timestamps: *const f32,
        segment_durations: *const f32,
        segment_texts: *const c_char,
        segment_texts_arr: *const *const c_char,
        segment_count: i32,
    }

    #[repr(C)]
    struct SherpaOnnxSileroVadModelConfig {
        model: *const c_char,
        threshold: f32,
        min_silence_duration: f32,
        min_speech_duration: f32,
        window_size: i32,
        max_speech_duration: f32,
    }

    #[repr(C)]
    struct SherpaOnnxTenVadModelConfig {
        model: *const c_char,
        threshold: f32,
        min_silence_duration: f32,
        min_speech_duration: f32,
        window_size: i32,
        max_speech_duration: f32,
    }

    #[repr(C)]
    struct SherpaOnnxVadModelConfig {
        silero_vad: SherpaOnnxSileroVadModelConfig,
        sample_rate: i32,
        num_threads: i32,
        provider: *const c_char,
        debug: i32,
        ten_vad: SherpaOnnxTenVadModelConfig,
    }

    #[repr(C)]
    struct SherpaOnnxSpeechSegment {
        start: i64,
        samples: *mut f32,
        n: i32,
    }

    unsafe extern "C" {
        fn SherpaOnnxCreateOfflineRecognizer(
            config: *const SherpaOnnxOfflineRecognizerConfig,
        ) -> *const c_void;
        fn SherpaOnnxDestroyOfflineRecognizer(recognizer: *const c_void);
        fn SherpaOnnxCreateOfflineStream(recognizer: *const c_void) -> *const c_void;
        fn SherpaOnnxDestroyOfflineStream(stream: *const c_void);
        fn SherpaOnnxOfflineStreamSetOption(
            stream: *const c_void,
            key: *const c_char,
            value: *const c_char,
        );
        fn SherpaOnnxAcceptWaveformOffline(
            stream: *const c_void,
            sample_rate: i32,
            samples: *const f32,
            n: i32,
        );
        fn SherpaOnnxDecodeOfflineStream(recognizer: *const c_void, stream: *const c_void);
        fn SherpaOnnxGetOfflineStreamResult(
            stream: *const c_void,
        ) -> *const SherpaOnnxOfflineRecognizerResult;
        fn SherpaOnnxDestroyOfflineRecognizerResult(
            r: *const SherpaOnnxOfflineRecognizerResult,
        );

        fn SherpaOnnxCreateVoiceActivityDetector(
            config: *const SherpaOnnxVadModelConfig,
            buffer_size_in_seconds: f32,
        ) -> *const c_void;
        fn SherpaOnnxDestroyVoiceActivityDetector(p: *const c_void);
        fn SherpaOnnxVoiceActivityDetectorAcceptWaveform(
            p: *const c_void,
            samples: *const f32,
            n: i32,
        );
        fn SherpaOnnxVoiceActivityDetectorEmpty(p: *const c_void) -> i32;
        fn SherpaOnnxVoiceActivityDetectorDetected(p: *const c_void) -> i32;
        fn SherpaOnnxVoiceActivityDetectorPop(p: *const c_void);
        fn SherpaOnnxVoiceActivityDetectorClear(p: *const c_void);
        fn SherpaOnnxVoiceActivityDetectorFront(
            p: *const c_void,
        ) -> *const SherpaOnnxSpeechSegment;
        fn SherpaOnnxDestroySpeechSegment(p: *const SherpaOnnxSpeechSegment);
        fn SherpaOnnxVoiceActivityDetectorReset(p: *const c_void);
        fn SherpaOnnxVoiceActivityDetectorFlush(p: *const c_void);
    }

    fn path_cstring(path: &Path) -> Result<CString, AsrError> {
        CString::new(path.to_string_lossy().as_bytes()).map_err(|_| {
            AsrError::new(
                "local_asr.load",
                "ERR_LOCAL_ASR_INVALID_PATH",
                format!("Path contains interior NUL byte: {}", path.display()),
            )
        })
    }

    fn str_cstring(stage: &str, value: &str) -> Result<CString, AsrError> {
        CString::new(value.as_bytes()).map_err(|_| {
            AsrError::new(
                stage,
                "ERR_LOCAL_ASR_INVALID_STRING",
                "String parameter contains interior NUL byte",
            )
        })
    }

    struct StreamGuard(*const c_void);
    impl Drop for StreamGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { SherpaOnnxDestroyOfflineStream(self.0) };
            }
        }
    }

    struct ResultGuard(*const SherpaOnnxOfflineRecognizerResult);
    impl Drop for ResultGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { SherpaOnnxDestroyOfflineRecognizerResult(self.0) };
            }
        }
    }

    struct SegmentGuard(*const SherpaOnnxSpeechSegment);
    impl Drop for SegmentGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { SherpaOnnxDestroySpeechSegment(self.0) };
            }
        }
    }

    pub struct SileroVadEngine {
        vad: *const c_void,
        pending: Vec<f32>,
    }

    unsafe impl Send for SileroVadEngine {}

    impl SileroVadEngine {
        pub fn load(vad_model_path: &Path) -> Result<Self, AsrError> {
            let model_cstr = path_cstring(vad_model_path)?;
            let mut config: SherpaOnnxVadModelConfig = unsafe { mem::zeroed() };
            config.silero_vad.model = model_cstr.as_ptr();
            config.silero_vad.threshold = 0.45;
            config.silero_vad.min_silence_duration = 0.65;
            config.silero_vad.min_speech_duration = 0.25;
            config.silero_vad.window_size = SILERO_WINDOW_SAMPLES as i32;
            config.silero_vad.max_speech_duration = 25.0;
            config.sample_rate = ASR_SAMPLE_RATE;
            config.num_threads = 1;
            config.provider = c"cpu".as_ptr();
            config.debug = 0;

            let vad = unsafe { SherpaOnnxCreateVoiceActivityDetector(&config, 30.0) };
            drop(model_cstr);
            if vad.is_null() {
                return Err(AsrError::new(
                    "local_asr.load",
                    "ERR_LOCAL_ASR_VAD_INIT",
                    format!(
                        "SherpaOnnxCreateVoiceActivityDetector returned NULL for {}",
                        vad_model_path.display()
                    ),
                ));
            }
            Ok(Self {
                vad,
                pending: Vec::with_capacity(SILERO_WINDOW_SAMPLES * 2),
            })
        }

        pub fn reset(&mut self) {
            self.pending.clear();
            unsafe {
                SherpaOnnxVoiceActivityDetectorClear(self.vad);
                SherpaOnnxVoiceActivityDetectorReset(self.vad);
            }
        }

        pub fn feed_pcm16(&mut self, pcm16: &[u8]) -> VadPoll {
            let incoming = pcm16le_to_f32(pcm16);
            self.pending.extend_from_slice(&incoming);
            while self.pending.len() >= SILERO_WINDOW_SAMPLES {
                let window: Vec<f32> = self.pending.drain(..SILERO_WINDOW_SAMPLES).collect();
                unsafe {
                    SherpaOnnxVoiceActivityDetectorAcceptWaveform(
                        self.vad,
                        window.as_ptr(),
                        SILERO_WINDOW_SAMPLES as i32,
                    );
                }
            }
            let speech_detected = unsafe { SherpaOnnxVoiceActivityDetectorDetected(self.vad) != 0 };
            let has_segment = unsafe { SherpaOnnxVoiceActivityDetectorEmpty(self.vad) == 0 };
            VadPoll {
                speech_detected,
                has_segment,
                buffered_samples: self.pending.len(),
            }
        }

        pub fn take_segment(&mut self, flush: bool) -> Vec<f32> {
            if flush {
                if !self.pending.is_empty() {
                    self.pending.resize(SILERO_WINDOW_SAMPLES, 0.0);
                    let tail: Vec<f32> = self.pending.drain(..SILERO_WINDOW_SAMPLES).collect();
                    unsafe {
                        SherpaOnnxVoiceActivityDetectorAcceptWaveform(
                            self.vad,
                            tail.as_ptr(),
                            SILERO_WINDOW_SAMPLES as i32,
                        );
                    }
                }
                unsafe {
                    SherpaOnnxVoiceActivityDetectorFlush(self.vad);
                }
            }
            let mut combined = Vec::new();
            while unsafe { SherpaOnnxVoiceActivityDetectorEmpty(self.vad) == 0 } {
                let ptr = unsafe { SherpaOnnxVoiceActivityDetectorFront(self.vad) };
                let guard = SegmentGuard(ptr);
                if !guard.0.is_null() {
                    let seg = unsafe { &*guard.0 };
                    if seg.start >= 0 && !seg.samples.is_null() && seg.n > 0 {
                        let remaining = MAX_UTTERANCE_SAMPLES.saturating_sub(combined.len());
                        let take = (seg.n as usize).min(remaining);
                        if take > 0 {
                            let slice_ref = unsafe { slice::from_raw_parts(seg.samples, take) };
                            combined.extend_from_slice(slice_ref);
                        }
                    }
                }
                drop(guard);
                unsafe { SherpaOnnxVoiceActivityDetectorPop(self.vad) };
            }
            combined
        }
    }

    impl Drop for SileroVadEngine {
        fn drop(&mut self) {
            if !self.vad.is_null() {
                unsafe { SherpaOnnxDestroyVoiceActivityDetector(self.vad) };
            }
        }
    }

    pub struct OfflineAsrEngine {
        recognizer: *const c_void,
        pub pack_id: String,
    }

    unsafe impl Send for OfflineAsrEngine {}

    impl OfflineAsrEngine {
        pub fn load(pack: &ResolvedAsrPack) -> Result<Self, AsrError> {
            let tokens_cstr = path_cstring(&pack.tokens)?;
            let model_cstr = path_cstring(&pack.model)?;

            let mut config: SherpaOnnxOfflineRecognizerConfig = unsafe { mem::zeroed() };
            config.feat_config.sample_rate = ASR_SAMPLE_RATE;
            config.feat_config.feature_dim = 80;
            config.model_config.tokens = tokens_cstr.as_ptr();
            config.model_config.num_threads = 2;
            config.model_config.debug = 0;
            config.model_config.provider = c"cpu".as_ptr();
            config.model_config.sense_voice.model = model_cstr.as_ptr();
            config.model_config.sense_voice.language = c"auto".as_ptr();
            config.model_config.sense_voice.use_itn = 1;
            config.decoding_method = c"greedy_search".as_ptr();

            let recognizer = unsafe { SherpaOnnxCreateOfflineRecognizer(&config) };
            drop((tokens_cstr, model_cstr));
            if recognizer.is_null() {
                return Err(AsrError::new(
                    "local_asr.load",
                    "ERR_LOCAL_ASR_ENGINE_INIT",
                    format!(
                        "SherpaOnnxCreateOfflineRecognizer returned NULL for '{}'",
                        pack.id
                    ),
                ));
            }
            Ok(Self {
                recognizer,
                pack_id: pack.id.clone(),
            })
        }

        pub fn transcribe(
            &self,
            samples: &[f32],
            language: Option<&str>,
        ) -> Result<TranscribedSpeech, AsrError> {
            if samples.is_empty() {
                return Ok(TranscribedSpeech::default());
            }
            let capped_len = samples.len().min(MAX_UTTERANCE_SAMPLES);
            let input = &samples[..capped_len];
            let duration_ms = (input.len() as f64) * 1000.0 / (ASR_SAMPLE_RATE as f64);

            let started = Instant::now();
            let stream = StreamGuard(unsafe { SherpaOnnxCreateOfflineStream(self.recognizer) });
            if stream.0.is_null() {
                return Err(AsrError::new(
                    "local_asr.transcribe",
                    "ERR_LOCAL_ASR_STREAM_INIT",
                    "SherpaOnnxCreateOfflineStream returned NULL",
                ));
            }

            if let Some(lang) = language.map(str::trim).filter(|s| !s.is_empty()) {
                let val = str_cstring("local_asr.transcribe", lang)?;
                unsafe {
                    SherpaOnnxOfflineStreamSetOption(stream.0, c"language".as_ptr(), val.as_ptr());
                }
            }

            unsafe {
                SherpaOnnxAcceptWaveformOffline(
                    stream.0,
                    ASR_SAMPLE_RATE,
                    input.as_ptr(),
                    input.len() as i32,
                );
                SherpaOnnxDecodeOfflineStream(self.recognizer, stream.0);
            }

            let result_ptr = ResultGuard(unsafe { SherpaOnnxGetOfflineStreamResult(stream.0) });
            let decode_ms = started.elapsed().as_secs_f64() * 1000.0;
            if result_ptr.0.is_null() {
                return Err(AsrError::new(
                    "local_asr.transcribe",
                    "ERR_LOCAL_ASR_RESULT_NULL",
                    "SherpaOnnxGetOfflineStreamResult returned NULL",
                ));
            }
            let result = unsafe { &*result_ptr.0 };
            let text = if result.text.is_null() {
                String::new()
            } else {
                unsafe { CStr::from_ptr(result.text) }
                    .to_string_lossy()
                    .trim()
                    .to_owned()
            };
            let raw_lang = if result.lang.is_null() {
                String::new()
            } else {
                unsafe { CStr::from_ptr(result.lang) }
                    .to_string_lossy()
                    .into_owned()
            };
            let rtf = if duration_ms > 0.0 {
                decode_ms / duration_ms
            } else {
                0.0
            };
            Ok(TranscribedSpeech {
                text,
                lang: normalize_sense_voice_lang(&raw_lang),
                duration_ms,
                decode_ms,
                rtf,
            })
        }
    }

    impl Drop for OfflineAsrEngine {
        fn drop(&mut self) {
            if !self.recognizer.is_null() {
                unsafe { SherpaOnnxDestroyOfflineRecognizer(self.recognizer) };
            }
        }
    }
}

#[cfg(not(target_os = "ios"))]
mod unsupported {
    use super::{
        super::pack::{AsrError, ResolvedAsrPack},
        TranscribedSpeech, VadPoll,
    };
    use std::path::Path;

    pub struct SileroVadEngine;

    impl SileroVadEngine {
        pub fn load(_vad_model_path: &Path) -> Result<Self, AsrError> {
            Err(AsrError::new(
                "local_asr.load",
                "ERR_LOCAL_ASR_UNSUPPORTED_HOST",
                "Local offline ASR/VAD via sherpa-onnx is currently supported on iOS hosts only",
            ))
        }

        pub fn reset(&mut self) {}

        pub fn feed_pcm16(&mut self, _pcm16: &[u8]) -> VadPoll {
            VadPoll::default()
        }

        pub fn take_segment(&mut self, _flush: bool) -> Vec<f32> {
            Vec::new()
        }
    }

    pub struct OfflineAsrEngine {
        pub pack_id: String,
    }

    impl OfflineAsrEngine {
        pub fn load(_pack: &ResolvedAsrPack) -> Result<Self, AsrError> {
            Err(AsrError::new(
                "local_asr.load",
                "ERR_LOCAL_ASR_UNSUPPORTED_HOST",
                "Local offline ASR/VAD via sherpa-onnx is currently supported on iOS hosts only",
            ))
        }

        pub fn transcribe(
            &self,
            _samples: &[f32],
            _language: Option<&str>,
        ) -> Result<TranscribedSpeech, AsrError> {
            Err(AsrError::new(
                "local_asr.transcribe",
                "ERR_LOCAL_ASR_UNSUPPORTED_HOST",
                "Local offline ASR/VAD via sherpa-onnx is currently supported on iOS hosts only",
            ))
        }
    }
}

#[cfg(target_os = "ios")]
pub use ios::{OfflineAsrEngine, SileroVadEngine};
#[cfg(not(target_os = "ios"))]
pub use unsupported::{OfflineAsrEngine, SileroVadEngine};
