//! Local ASR + VAD model pack inspection and atomic streaming installation (`sense-voice-int8` + `silero_vad.onnx`).
use bzip2::bufread::MultiBzDecoder;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    future::{Future, poll_fn},
    io::{BufReader, BufWriter, Read, Write},
    path::{Component, Path, PathBuf},
    pin::pin,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    task::Poll,
    time::Duration,
};
use tar::{Archive, EntryType};
use tokio::sync::Notify;

pub const PACK_SENSE_VOICE_INT8: &str = "sense-voice-int8";
pub const ASR_ARCHIVE_REQUIRED_FILES: [&str; 2] = ["model.int8.onnx", "tokens.txt"];
pub const ASR_PACK_REQUIRED_FILES: [&str; 3] = [
    "model.int8.onnx",
    "tokens.txt",
    "silero_vad.onnx",
];

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AsrError {
    pub stage: String,
    pub code: String,
    pub reason: String,
}

impl AsrError {
    pub fn new(stage: &str, code: &str, reason: impl Into<String>) -> Self {
        Self {
            stage: stage.to_owned(),
            code: code.to_owned(),
            reason: reason.into(),
        }
    }
}

#[derive(Clone, Debug)]
pub struct PackDiskStatus {
    pub id: String,
    pub installed: bool,
    pub complete: bool,
    pub missing_files: Vec<String>,
    pub bytes_on_disk: f64,
}

#[derive(Clone, Debug)]
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub struct ResolvedAsrPack {
    pub id: String,
    pub model: PathBuf,
    pub tokens: PathBuf,
    pub silero_vad: PathBuf,
}

#[derive(Clone, Debug, Default)]
pub struct DownloadProgress {
    pub active: bool,
    pub pack_id: String,
    pub stage: String,
    pub downloaded_bytes: f64,
    pub total_bytes: f64,
    pub error_code: String,
    pub error_reason: String,
}

pub fn update_progress(
    progress: &Arc<Mutex<DownloadProgress>>,
    mutate: impl FnOnce(&mut DownloadProgress),
) {
    if let Ok(mut guard) = progress.lock() {
        mutate(&mut guard);
    }
}

fn dir_size_bytes(path: &Path) -> u64 {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return 0;
    };
    if meta.file_type().is_symlink() {
        return 0;
    }
    if meta.is_file() {
        return meta.len();
    }
    if !meta.is_dir() {
        return 0;
    }
    let Ok(entries) = fs::read_dir(path) else {
        return 0;
    };
    let mut total = 0u64;
    for entry in entries.flatten() {
        total = total.saturating_add(dir_size_bytes(&entry.path()));
    }
    total
}

fn missing_required_files(dir: &Path, required: &[&str]) -> Vec<String> {
    required
        .iter()
        .filter(|rel| !dir.join(rel).is_file())
        .map(|rel| (*rel).to_owned())
        .collect()
}

pub fn inspect_pack(asr_dir: &Path) -> PackDiskStatus {
    let dir = asr_dir.join(PACK_SENSE_VOICE_INT8);
    if !dir.is_dir() {
        return PackDiskStatus {
            id: PACK_SENSE_VOICE_INT8.to_owned(),
            installed: false,
            complete: false,
            missing_files: ASR_PACK_REQUIRED_FILES
                .iter()
                .map(|s| (*s).to_owned())
                .collect(),
            bytes_on_disk: 0.0,
        };
    }
    let missing_files = missing_required_files(&dir, &ASR_PACK_REQUIRED_FILES);
    let complete = missing_files.is_empty();
    let bytes_on_disk = dir_size_bytes(&dir) as f64;
    PackDiskStatus {
        id: PACK_SENSE_VOICE_INT8.to_owned(),
        installed: true,
        complete,
        missing_files,
        bytes_on_disk,
    }
}

pub fn resolve_pack_for_load(asr_dir: &Path) -> Result<ResolvedAsrPack, AsrError> {
    let dir = asr_dir.join(PACK_SENSE_VOICE_INT8);
    if !dir.is_dir() {
        return Err(AsrError::new(
            "local_asr.load",
            "ERR_LOCAL_ASR_PACK_NOT_INSTALLED",
            format!(
                "ASR model pack '{}' is not installed in {}",
                PACK_SENSE_VOICE_INT8,
                dir.display()
            ),
        ));
    }
    let missing = missing_required_files(&dir, &ASR_PACK_REQUIRED_FILES);
    if !missing.is_empty() {
        return Err(AsrError::new(
            "local_asr.load",
            "ERR_LOCAL_ASR_PACK_INCOMPLETE",
            format!(
                "ASR model pack '{}' is missing required files: {}",
                PACK_SENSE_VOICE_INT8,
                missing.join(", ")
            ),
        ));
    }
    Ok(ResolvedAsrPack {
        id: PACK_SENSE_VOICE_INT8.to_owned(),
        model: dir.join("model.int8.onnx"),
        tokens: dir.join("tokens.txt"),
        silero_vad: dir.join("silero_vad.onnx"),
    })
}

pub fn remove_pack_dir(asr_dir: &Path) -> Result<(), AsrError> {
    let dir = asr_dir.join(PACK_SENSE_VOICE_INT8);
    if dir.exists() {
        fs::remove_dir_all(&dir).map_err(|error| {
            AsrError::new(
                "local_asr.pack.remove",
                "ERR_LOCAL_ASR_REMOVE_FAILED",
                format!("Failed to remove ASR pack directory: {error}"),
            )
        })?;
    }
    let staging = asr_dir.join(format!(".{PACK_SENSE_VOICE_INT8}.staging"));
    let _ = fs::remove_dir_all(&staging);
    let backup = asr_dir.join(format!(".{PACK_SENSE_VOICE_INT8}.backup"));
    let _ = fs::remove_dir_all(&backup);
    Ok(())
}

fn sanitize_archive_path(raw: &Path) -> Result<Option<PathBuf>, AsrError> {
    let mut clean = PathBuf::new();
    for component in raw.components() {
        match component {
            Component::Normal(part) => clean.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(AsrError::new(
                    "local_asr.pack.extract",
                    "ERR_LOCAL_ASR_ARCHIVE_TRAVERSAL",
                    format!("Unsafe archive entry path rejected: {}", raw.display()),
                ));
            }
        }
    }
    if clean.as_os_str().is_empty() {
        Ok(None)
    } else {
        Ok(Some(clean))
    }
}

fn copy_with_cancel<R: Read, W: Write>(
    reader: &mut R,
    writer: &mut W,
    cancel: &AtomicBool,
) -> Result<u64, AsrError> {
    let mut buffer = [0u8; 64 * 1024];
    let mut copied = 0u64;
    loop {
        if cancel.load(Ordering::Acquire) {
            return Err(AsrError::new(
                "local_asr.pack.extract",
                "ERR_LOCAL_ASR_CANCELLED",
                "ASR model pack installation cancelled",
            ));
        }
        let read = reader.read(&mut buffer).map_err(|error| {
            AsrError::new(
                "local_asr.pack.extract",
                "ERR_LOCAL_ASR_EXTRACT_IO",
                format!("Failed reading compressed archive stream: {error}"),
            )
        })?;
        if read == 0 {
            break;
        }
        writer.write_all(&buffer[..read]).map_err(|error| {
            AsrError::new(
                "local_asr.pack.extract",
                "ERR_LOCAL_ASR_EXTRACT_WRITE",
                format!("Failed writing extracted file: {error}"),
            )
        })?;
        copied = copied.saturating_add(read as u64);
    }
    Ok(copied)
}

fn pick_unwrapped_root(staging_dir: &Path, required: &[&str]) -> PathBuf {
    if missing_required_files(staging_dir, required).is_empty() {
        return staging_dir.to_path_buf();
    }
    let Ok(entries) = fs::read_dir(staging_dir) else {
        return staging_dir.to_path_buf();
    };
    let mut subdirs = Vec::new();
    for entry in entries.flatten() {
        if entry.path().is_dir() {
            subdirs.push(entry.path());
        }
    }
    if subdirs.len() == 1 && missing_required_files(&subdirs[0], required).is_empty() {
        return subdirs.remove(0);
    }
    staging_dir.to_path_buf()
}

struct DirCleanupGuard(PathBuf);
impl Drop for DirCleanupGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct FileCleanupGuard(PathBuf);
impl Drop for FileCleanupGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

pub struct StagedAsrPack {
    asr_dir: PathBuf,
    candidate: PathBuf,
    _cleanup: DirCleanupGuard,
}

impl StagedAsrPack {
    /// Atomically swap the verified staged pack into `<asr_dir>/sense-voice-int8`.
    pub fn commit(self) -> Result<(), AsrError> {
        let final_dir = self.asr_dir.join(PACK_SENSE_VOICE_INT8);
        let backup_dir = self.asr_dir.join(format!(".{PACK_SENSE_VOICE_INT8}.backup"));
        let _ = fs::remove_dir_all(&backup_dir);
        let had_existing = final_dir.exists();
        if had_existing {
            fs::rename(&final_dir, &backup_dir).map_err(|error| {
                AsrError::new(
                    "local_asr.pack.install",
                    "ERR_LOCAL_ASR_INSTALL_SWAP",
                    format!("Cannot move previous ASR pack aside: {error}"),
                )
            })?;
        }
        if let Err(error) = fs::rename(&self.candidate, &final_dir) {
            if had_existing {
                let _ = fs::rename(&backup_dir, &final_dir);
            }
            return Err(AsrError::new(
                "local_asr.pack.install",
                "ERR_LOCAL_ASR_INSTALL_SWAP",
                format!("Cannot activate extracted ASR pack: {error}"),
            ));
        }
        if had_existing {
            let _ = fs::remove_dir_all(&backup_dir);
        }
        Ok(())
    }
}

/// Unpack a SenseVoice `.tar.bz2` archive and copy a verified `silero_vad.onnx` into a private staging dir.
pub fn stage_asr_pack_from_files(
    archive_path: &Path,
    vad_path: &Path,
    asr_dir: &Path,
    cancel: &AtomicBool,
) -> Result<StagedAsrPack, AsrError> {
    fs::create_dir_all(asr_dir).map_err(|error| {
        AsrError::new(
            "local_asr.pack.extract",
            "ERR_LOCAL_ASR_STORAGE_INIT",
            format!("Cannot create ASR storage directory: {error}"),
        )
    })?;
    let staging = asr_dir.join(format!(".{PACK_SENSE_VOICE_INT8}.staging"));
    let _ = fs::remove_dir_all(&staging);
    fs::create_dir_all(&staging).map_err(|error| {
        AsrError::new(
            "local_asr.pack.extract",
            "ERR_LOCAL_ASR_STORAGE_INIT",
            format!("Cannot create ASR staging directory: {error}"),
        )
    })?;
    let cleanup = DirCleanupGuard(staging.clone());

    let file = File::open(archive_path).map_err(|error| {
        AsrError::new(
            "local_asr.pack.extract",
            "ERR_LOCAL_ASR_ARCHIVE_OPEN",
            format!("Cannot open downloaded ASR archive: {error}"),
        )
    })?;
    let decoder = MultiBzDecoder::new(BufReader::with_capacity(256 * 1024, file));
    let mut archive = Archive::new(decoder);
    let entries = archive.entries().map_err(|error| {
        AsrError::new(
            "local_asr.pack.extract",
            "ERR_LOCAL_ASR_ARCHIVE_INVALID",
            format!("Cannot iterate ASR tar.bz2 entries: {error}"),
        )
    })?;

    for entry_result in entries {
        if cancel.load(Ordering::Acquire) {
            return Err(AsrError::new(
                "local_asr.pack.extract",
                "ERR_LOCAL_ASR_CANCELLED",
                "ASR model pack installation cancelled",
            ));
        }
        let mut entry = entry_result.map_err(|error| {
            AsrError::new(
                "local_asr.pack.extract",
                "ERR_LOCAL_ASR_ARCHIVE_INVALID",
                format!("Corrupt ASR tar.bz2 entry: {error}"),
            )
        })?;
        let entry_type = entry.header().entry_type();
        if entry_type == EntryType::XGlobalHeader || entry_type == EntryType::XHeader {
            continue;
        }
        if !entry_type.is_file() && !entry_type.is_dir() {
            return Err(AsrError::new(
                "local_asr.pack.extract",
                "ERR_LOCAL_ASR_ARCHIVE_ENTRY_TYPE",
                format!("Unsupported tar entry type: {entry_type:?}"),
            ));
        }
        let raw_path = entry.path().map_err(|error| {
            AsrError::new(
                "local_asr.pack.extract",
                "ERR_LOCAL_ASR_ARCHIVE_PATH",
                format!("Invalid tar entry path: {error}"),
            )
        })?;
        let Some(rel_path) = sanitize_archive_path(&raw_path)? else {
            continue;
        };
        let target_path = staging.join(&rel_path);
        if entry_type.is_dir() {
            fs::create_dir_all(&target_path).map_err(|error| {
                AsrError::new(
                    "local_asr.pack.extract",
                    "ERR_LOCAL_ASR_EXTRACT_WRITE",
                    format!("Cannot create directory {}: {error}", target_path.display()),
                )
            })?;
            continue;
        }
        if let Some(parent) = target_path.parent() {
            fs::create_dir_all(parent).map_err(|error| {
                AsrError::new(
                    "local_asr.pack.extract",
                    "ERR_LOCAL_ASR_EXTRACT_WRITE",
                    format!("Cannot create parent directory: {error}"),
                )
            })?;
        }
        let out_file = File::create(&target_path).map_err(|error| {
            AsrError::new(
                "local_asr.pack.extract",
                "ERR_LOCAL_ASR_EXTRACT_WRITE",
                format!("Cannot create file {}: {error}", target_path.display()),
            )
        })?;
        let mut writer = BufWriter::with_capacity(256 * 1024, out_file);
        copy_with_cancel(&mut entry, &mut writer, cancel)?;
        writer.flush().map_err(|error| {
            AsrError::new(
                "local_asr.pack.extract",
                "ERR_LOCAL_ASR_EXTRACT_WRITE",
                format!("Cannot flush file {}: {error}", target_path.display()),
            )
        })?;
    }

    let candidate = pick_unwrapped_root(&staging, &ASR_ARCHIVE_REQUIRED_FILES);
    let missing_asr = missing_required_files(&candidate, &ASR_ARCHIVE_REQUIRED_FILES);
    if !missing_asr.is_empty() {
        return Err(AsrError::new(
            "local_asr.pack.verify",
            "ERR_LOCAL_ASR_INCOMPLETE_PACK",
            format!(
                "Extracted ASR archive is missing required files: {}",
                missing_asr.join(", ")
            ),
        ));
    }

    if !vad_path.is_file() {
        return Err(AsrError::new(
            "local_asr.pack.verify",
            "ERR_LOCAL_ASR_INCOMPLETE_PACK",
            format!("Downloaded Silero VAD file missing: {}", vad_path.display()),
        ));
    }
    fs::copy(vad_path, candidate.join("silero_vad.onnx")).map_err(|error| {
        AsrError::new(
            "local_asr.pack.extract",
            "ERR_LOCAL_ASR_EXTRACT_WRITE",
            format!("Cannot place silero_vad.onnx into staged pack: {error}"),
        )
    })?;

    let missing_all = missing_required_files(&candidate, &ASR_PACK_REQUIRED_FILES);
    if !missing_all.is_empty() {
        return Err(AsrError::new(
            "local_asr.pack.verify",
            "ERR_LOCAL_ASR_INCOMPLETE_PACK",
            format!(
                "Staged ASR pack is missing required files: {}",
                missing_all.join(", ")
            ),
        ));
    }

    Ok(StagedAsrPack {
        asr_dir: asr_dir.to_path_buf(),
        candidate,
        _cleanup: cleanup,
    })
}

pub async fn race_cancel<F, T>(
    fut: F,
    cancel: &AtomicBool,
    notify: &Notify,
) -> Result<T, AsrError>
where
    F: Future<Output = T>,
{
    let mut fut = pin!(fut);
    let mut notified = pin!(notify.notified());
    poll_fn(|cx| {
        if cancel.load(Ordering::Acquire) {
            return Poll::Ready(Err(AsrError::new(
                "local_asr.pack.download",
                "ERR_LOCAL_ASR_CANCELLED",
                "ASR model pack download cancelled",
            )));
        }
        if let Poll::Ready(value) = fut.as_mut().poll(cx) {
            return Poll::Ready(Ok(value));
        }
        if notified.as_mut().poll(cx).is_ready() {
            if cancel.load(Ordering::Acquire) {
                return Poll::Ready(Err(AsrError::new(
                    "local_asr.pack.download",
                    "ERR_LOCAL_ASR_CANCELLED",
                    "ASR model pack download cancelled",
                )));
            }
            notified.set(notify.notified());
            cx.waker().wake_by_ref();
        } else if cancel.load(Ordering::Acquire) {
            return Poll::Ready(Err(AsrError::new(
                "local_asr.pack.download",
                "ERR_LOCAL_ASR_CANCELLED",
                "ASR model pack download cancelled",
            )));
        }
        Poll::Pending
    })
    .await
}

fn redact_url(raw: &str) -> String {
    let without_query = raw.split(['?', '#']).next().unwrap_or(raw);
    if let Some((scheme, rest)) = without_query.split_once("://") {
        let stripped = match rest.split_once('@') {
            Some((_creds, after)) if !rest.split_once('/').is_some_and(|(h, _)| !h.contains('@')) => after,
            _ => rest,
        };
        return format!("{scheme}://{stripped}");
    }
    without_query.to_owned()
}

fn validate_https_url(url: &str, label: &str) -> Result<(), AsrError> {
    if !url.starts_with("https://") {
        return Err(AsrError::new(
            "local_asr.pack.download",
            "ERR_LOCAL_ASR_INVALID_URL",
            format!(
                "Only https:// URLs are allowed for {label} download: {}",
                redact_url(url)
            ),
        ));
    }
    Ok(())
}

async fn download_verified_file(
    client: &reqwest::Client,
    url: &str,
    expected_sha256: Option<&str>,
    dest_path: &Path,
    base_downloaded: u64,
    cancel: &AtomicBool,
    cancel_notify: &Notify,
    progress: &Arc<Mutex<DownloadProgress>>,
) -> Result<u64, AsrError> {
    let safe_url = redact_url(url);
    let mut response = race_cancel(client.get(url).send(), cancel, cancel_notify)
        .await?
        .map_err(|error| {
            let code = if error.is_timeout() {
                "ERR_LOCAL_ASR_DOWNLOAD_TIMEOUT"
            } else {
                "ERR_LOCAL_ASR_DOWNLOAD_REQUEST"
            };
            AsrError::new(
                "local_asr.pack.download",
                code,
                format!("HTTP request failed for {safe_url}: {error}"),
            )
        })?;

    let status = response.status();
    if !status.is_success() {
        return Err(AsrError::new(
            "local_asr.pack.download",
            format!("HTTP_{}", status.as_u16()).as_str(),
            format!("Model download returned HTTP {}: {safe_url}", status.as_u16()),
        ));
    }

    let content_len = response.content_length().unwrap_or(0);
    let reported_total = base_downloaded.saturating_add(content_len);
    update_progress(progress, |p| {
        if reported_total > 0 {
            p.total_bytes = reported_total as f64;
        }
    });

    let out_file = File::create(dest_path).map_err(|error| {
        AsrError::new(
            "local_asr.pack.download",
            "ERR_LOCAL_ASR_TEMP_WRITE",
            format!("Cannot create download temp file: {error}"),
        )
    })?;
    let mut writer = BufWriter::with_capacity(256 * 1024, out_file);
    let mut hasher = Sha256::new();
    let mut downloaded = 0u64;

    loop {
        if cancel.load(Ordering::Acquire) {
            return Err(AsrError::new(
                "local_asr.pack.download",
                "ERR_LOCAL_ASR_CANCELLED",
                "ASR model pack download cancelled",
            ));
        }
        let next = race_cancel(response.chunk(), cancel, cancel_notify)
            .await?
            .map_err(|error| {
                let code = if error.is_timeout() {
                    "ERR_LOCAL_ASR_DOWNLOAD_TIMEOUT"
                } else {
                    "ERR_LOCAL_ASR_DOWNLOAD_STREAM"
                };
                AsrError::new(
                    "local_asr.pack.download",
                    code,
                    format!("Download stream interrupted for {safe_url}: {error}"),
                )
            })?;
        let Some(chunk) = next else {
            break;
        };
        hasher.update(&chunk);
        writer.write_all(&chunk).map_err(|error| {
            AsrError::new(
                "local_asr.pack.download",
                "ERR_LOCAL_ASR_TEMP_WRITE",
                format!("Failed writing downloaded chunk: {error}"),
            )
        })?;
        downloaded = downloaded.saturating_add(chunk.len() as u64);
        update_progress(progress, |p| {
            p.downloaded_bytes = base_downloaded.saturating_add(downloaded) as f64;
        });
    }

    writer.flush().map_err(|error| {
        AsrError::new(
            "local_asr.pack.download",
            "ERR_LOCAL_ASR_TEMP_WRITE",
            format!("Failed flushing downloaded file: {error}"),
        )
    })?;
    drop(writer);

    if let Some(expected) = expected_sha256.map(str::trim).filter(|s| !s.is_empty()) {
        let digest = hasher.finalize();
        let actual: String = digest.iter().map(|b| format!("{b:02x}")).collect();
        if !actual.eq_ignore_ascii_case(expected) {
            return Err(AsrError::new(
                "local_asr.pack.verify",
                "ERR_LOCAL_ASR_SHA256_MISMATCH",
                format!(
                    "SHA256 mismatch for {safe_url}: expected {expected}, got {actual}"
                ),
            ));
        }
    }

    Ok(downloaded)
}

/// Stream-download SenseVoice `.tar.bz2` + `silero_vad.onnx`, verify SHA256, and stage safely.
pub async fn download_and_stage_pack(
    asr_dir: PathBuf,
    asr_url: String,
    asr_sha256: Option<String>,
    vad_url: String,
    vad_sha256: Option<String>,
    cancel: Arc<AtomicBool>,
    cancel_notify: Arc<Notify>,
    progress: Arc<Mutex<DownloadProgress>>,
) -> Result<StagedAsrPack, AsrError> {
    update_progress(&progress, |p| {
        p.active = true;
        p.pack_id = PACK_SENSE_VOICE_INT8.to_owned();
        p.stage = "downloading".to_owned();
        p.downloaded_bytes = 0.0;
        p.total_bytes = 0.0;
        p.error_code.clear();
        p.error_reason.clear();
    });

    validate_https_url(&asr_url, "SenseVoice ASR archive")?;
    validate_https_url(&vad_url, "Silero VAD model")?;

    fs::create_dir_all(&asr_dir).map_err(|error| {
        AsrError::new(
            "local_asr.pack.download",
            "ERR_LOCAL_ASR_STORAGE_INIT",
            format!("Cannot create ASR storage directory: {error}"),
        )
    })?;

    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .read_timeout(Duration::from_secs(30))
        .build()
        .map_err(|error| {
            AsrError::new(
                "local_asr.pack.download",
                "ERR_LOCAL_ASR_HTTP_CLIENT",
                format!("Cannot build HTTPS client: {error}"),
            )
        })?;

    let archive_path = asr_dir.join(format!(".{PACK_SENSE_VOICE_INT8}.download.tar.bz2"));
    let _archive_cleanup = FileCleanupGuard(archive_path.clone());
    let vad_path = asr_dir.join(format!(".{PACK_SENSE_VOICE_INT8}.download.silero_vad.onnx"));
    let _vad_cleanup = FileCleanupGuard(vad_path.clone());

    let asr_bytes = download_verified_file(
        &client,
        &asr_url,
        asr_sha256.as_deref(),
        &archive_path,
        0,
        &cancel,
        &cancel_notify,
        &progress,
    )
    .await?;

    let vad_bytes = download_verified_file(
        &client,
        &vad_url,
        vad_sha256.as_deref(),
        &vad_path,
        asr_bytes,
        &cancel,
        &cancel_notify,
        &progress,
    )
    .await?;

    update_progress(&progress, |p| {
        p.stage = "extracting".to_owned();
        p.downloaded_bytes = asr_bytes.saturating_add(vad_bytes) as f64;
        p.total_bytes = asr_bytes.saturating_add(vad_bytes) as f64;
    });

    let cancel_for_extract = cancel.clone();
    let archive_for_extract = archive_path.clone();
    let vad_for_extract = vad_path.clone();
    let dir_for_extract = asr_dir.clone();
    let staged = tokio::task::spawn_blocking(move || {
        stage_asr_pack_from_files(
            &archive_for_extract,
            &vad_for_extract,
            &dir_for_extract,
            &cancel_for_extract,
        )
    })
    .await
    .map_err(|error| {
        AsrError::new(
            "local_asr.pack.extract",
            "ERR_LOCAL_ASR_WORKER_JOIN",
            format!("ASR archive extraction task panicked or aborted: {error}"),
        )
    })??;

    Ok(staged)
}
