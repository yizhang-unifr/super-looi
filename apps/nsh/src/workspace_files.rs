//! App-owned workspace file browser, iOS Files App (`Documents/`) mirror, and native share sheet.
//!
//! Security boundary: strictly limited to virtual `/workspace` and `/home/exports` inside
//! `<data_dir>/node-compat/files/`. Private vault secrets, SQLite databases, and voice models
//! are never listed, read, synced, or shared.
use nsh_core::prelude::*;
use std::{
    collections::HashSet,
    fs,
    io::Read,
    path::{Component, Path, PathBuf},
    time::UNIX_EPOCH,
};

const MAX_LIST_ENTRIES: usize = 400;
const DEFAULT_PREVIEW_BYTES: usize = 256 * 1024;
const MAX_PREVIEW_BYTES: usize = 1024 * 1024;

#[cfg(target_os = "ios")]
mod ios {
    use std::{
        ffi::{CStr, CString, c_char, c_int, c_void},
        path::PathBuf,
        sync::Mutex,
    };
    use tokio::sync::oneshot;

    unsafe extern "C" {
        fn looi_ios_documents_dir(buf: *mut c_char, cap: usize) -> c_int;
        fn looi_ios_share_file(
            path_cstr: *const c_char,
            ctx: *mut c_void,
            cb: unsafe extern "C" fn(*mut c_void, c_int, *const c_char),
        );
    }

    pub(super) fn documents_dir() -> Option<PathBuf> {
        let mut buf = vec![0u8; 4096];
        let written = unsafe { looi_ios_documents_dir(buf.as_mut_ptr().cast(), buf.len()) };
        if written <= 0 {
            return None;
        }
        let s = std::str::from_utf8(&buf[..written as usize]).ok()?;
        Some(PathBuf::from(s))
    }

    struct ShareCallbackCtx {
        tx: Mutex<Option<oneshot::Sender<super::NativeShareFileResult>>>,
    }

    unsafe extern "C" fn on_share_done(ctx: *mut c_void, status: c_int, detail: *const c_char) {
        if ctx.is_null() {
            return;
        }
        // SAFETY: `ctx` was allocated via `Box::into_raw` in `share_file` and is invoked once.
        let boxed = unsafe { Box::from_raw(ctx.cast::<ShareCallbackCtx>()) };
        let detail_str = if detail.is_null() {
            String::new()
        } else {
            unsafe { CStr::from_ptr(detail) }
                .to_string_lossy()
                .into_owned()
        };
        let result = match status {
            0 => super::NativeShareFileResult {
                shared: true,
                cancelled: false,
                activity_type: if detail_str.is_empty() {
                    None
                } else {
                    Some(detail_str)
                },
                failure: None,
            },
            1 => super::NativeShareFileResult {
                shared: false,
                cancelled: true,
                activity_type: None,
                failure: None,
            },
            -2 => super::NativeShareFileResult::err(
                "workspace.share.file",
                "ERR_FILE_NOT_FOUND",
                &detail_str,
            ),
            -3 => super::NativeShareFileResult::err(
                "workspace.share.present",
                "ERR_NO_PRESENTER",
                &detail_str,
            ),
            _ => super::NativeShareFileResult::err(
                "workspace.share.activity",
                "ERR_SHARE_FAILED",
                if detail_str.is_empty() {
                    "iOS share sheet failed"
                } else {
                    &detail_str
                },
            ),
        };
        if let Some(tx) = boxed.tx.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = tx.send(result);
        }
    }

    pub(super) async fn share_file(host_path: PathBuf) -> super::NativeShareFileResult {
        let Ok(c_path) = CString::new(host_path.to_string_lossy().as_bytes()) else {
            return super::NativeShareFileResult::err(
                "workspace.share.path",
                "ERR_INVALID_PATH",
                "File path contains NUL byte",
            );
        };
        let (tx, rx) = oneshot::channel();
        let ctx = Box::into_raw(Box::new(ShareCallbackCtx {
            tx: Mutex::new(Some(tx)),
        }));
        unsafe {
            looi_ios_share_file(c_path.as_ptr(), ctx.cast(), on_share_done);
        }
        match rx.await {
            Ok(result) => result,
            Err(_) => super::NativeShareFileResult::err(
                "workspace.share.present",
                "ERR_SHARE_CANCELLED",
                "Share sheet callback dropped before completion",
            ),
        }
    }
}

/// Structured native workspace file failure preserved across the JS boundary.
#[derive(Clone, Debug, PartialEq, Eq, JsObject)]
pub struct WorkspaceFileFailure {
    pub stage: String,
    pub code: String,
    pub reason: String,
}

/// Single file entry inside `/workspace` or `/home/exports`.
#[derive(Clone, Debug, PartialEq, JsObject)]
pub struct WorkspaceFileEntry {
    #[prop(rename = "virtualPath")]
    pub virtual_path: String,
    pub name: String,
    pub root: String,
    #[prop(rename = "sizeBytes")]
    pub size_bytes: f64,
    #[prop(rename = "modifiedAtMs")]
    pub modified_at_ms: f64,
    #[prop(rename = "isText")]
    pub is_text: bool,
}

/// Bounded UTF-8 preview for a workspace file.
#[derive(Clone, Debug, PartialEq, JsObject)]
pub struct WorkspaceFilePreview {
    #[prop(rename = "virtualPath")]
    pub virtual_path: String,
    pub name: String,
    pub content: String,
    #[prop(rename = "sizeBytes")]
    pub size_bytes: f64,
    pub truncated: bool,
    #[prop(rename = "isBinary")]
    pub is_binary: bool,
}

/// Summary of mirroring `/workspace` and `/home/exports` into iOS Files App (`Documents/`).
#[derive(Clone, Debug, PartialEq, Eq, JsObject)]
pub struct WorkspaceSyncResult {
    pub supported: bool,
    #[prop(rename = "syncedCount")]
    pub synced_count: u32,
    #[prop(rename = "destinationLabel")]
    pub destination_label: String,
}

/// Result returned by `WorkspaceFileHost.shareFile`.
#[derive(Clone, Debug, PartialEq, Eq, JsObject)]
pub struct NativeShareFileResult {
    pub shared: bool,
    pub cancelled: bool,
    #[prop(rename = "activityType", skip_none)]
    pub activity_type: Option<String>,
    #[prop(skip_none)]
    pub failure: Option<WorkspaceFileFailure>,
}

impl NativeShareFileResult {
    pub(crate) fn err(stage: &str, code: &str, reason: &str) -> Self {
        Self {
            shared: false,
            cancelled: false,
            activity_type: None,
            failure: Some(WorkspaceFileFailure {
                stage: stage.to_owned(),
                code: code.to_owned(),
                reason: reason.to_owned(),
            }),
        }
    }
}

/// Native workspace file browser, iOS Files App mirror, and share sheet host.
#[class]
pub struct WorkspaceFileHost {
    files_root: PathBuf,
}

fn allowed_root_for_virtual_path(virtual_path: &str) -> Option<(&'static str, &'static str, &str)> {
    let trimmed = virtual_path.trim();
    if trimmed.contains('\0') || trimmed.contains('\\') {
        return None;
    }
    if let Some(rest) = trimmed.strip_prefix("/workspace/") {
        Some(("workspace", "workspace", rest))
    } else if let Some(rest) = trimmed.strip_prefix("/home/exports/") {
        Some(("exports", "home/exports", rest))
    } else {
        None
    }
}

fn resolve_safe_host_path(files_root: &Path, virtual_path: &str) -> Result<PathBuf, String> {
    let Some((_, host_subdir, rel_raw)) = allowed_root_for_virtual_path(virtual_path) else {
        return Err(
            "workspace.path:ERR_FORBIDDEN_PATH:Only files under /workspace/ or /home/exports/ are accessible"
                .into(),
        );
    };
    let mut clean_rel = PathBuf::new();
    for comp in Path::new(rel_raw).components() {
        match comp {
            Component::Normal(part) => {
                if part.to_string_lossy().starts_with('.') {
                    return Err(
                        "workspace.path:ERR_HIDDEN_PATH:Hidden files are not accessible".into(),
                    );
                }
                clean_rel.push(part);
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(
                    "workspace.path:ERR_PATH_TRAVERSAL:Path traversal is not allowed".into(),
                );
            }
        }
    }
    if clean_rel.as_os_str().is_empty() {
        return Err("workspace.path:ERR_INVALID_PATH:File path cannot be empty".into());
    }
    let root_dir = files_root.join(host_subdir);
    let candidate = root_dir.join(&clean_rel);
    let canonical_root = fs::canonicalize(&root_dir).unwrap_or(root_dir);
    let canonical_file = fs::canonicalize(&candidate).map_err(|e| {
        format!("workspace.path:ERR_FILE_NOT_FOUND:Cannot access {virtual_path}: {e}")
    })?;
    if !canonical_file.starts_with(&canonical_root) {
        return Err("workspace.path:ERR_SYMLINK_ESCAPE:Resolved path escapes workspace root".into());
    }
    if !canonical_file.is_file() {
        return Err("workspace.path:ERR_NOT_A_FILE:Target path is not a regular file".into());
    }
    Ok(canonical_file)
}

fn is_likely_text_extension(name: &str) -> bool {
    let ext = Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());
    matches!(
        ext.as_deref(),
        Some(
            "md" | "markdown"
                | "txt"
                | "json"
                | "jsonl"
                | "csv"
                | "tsv"
                | "yaml"
                | "yml"
                | "toml"
                | "xml"
                | "html"
                | "htm"
                | "css"
                | "js"
                | "ts"
                | "tsx"
                | "jsx"
                | "py"
                | "rs"
                | "sql"
                | "sh"
                | "log"
                | "tex"
                | "bib"
        )
    )
}

fn should_skip_dir_name(name: &str) -> bool {
    name.starts_with('.') || matches!(name, "node_modules" | "__pycache__" | "target")
}

fn collect_entries_under(
    base_dir: &Path,
    virtual_prefix: &str,
    root_label: &str,
    out: &mut Vec<WorkspaceFileEntry>,
) {
    if !base_dir.is_dir() {
        return;
    }
    let mut stack = vec![(base_dir.to_path_buf(), String::new())];
    while let Some((dir, rel_prefix)) = stack.pop() {
        let Ok(read_dir) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in read_dir.flatten() {
            if out.len() >= MAX_LIST_ENTRIES {
                return;
            }
            let file_name = entry.file_name().to_string_lossy().into_owned();
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            if file_type.is_symlink() {
                continue;
            }
            if file_type.is_dir() {
                if should_skip_dir_name(&file_name) {
                    continue;
                }
                let next_rel = if rel_prefix.is_empty() {
                    file_name
                } else {
                    format!("{rel_prefix}/{file_name}")
                };
                stack.push((entry.path(), next_rel));
            } else if file_type.is_file() {
                if file_name.starts_with('.') {
                    continue;
                }
                let Ok(meta) = entry.metadata() else {
                    continue;
                };
                let modified_at_ms = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_secs_f64() * 1000.0)
                    .unwrap_or(0.0);
                let rel_path = if rel_prefix.is_empty() {
                    file_name.clone()
                } else {
                    format!("{rel_prefix}/{file_name}")
                };
                out.push(WorkspaceFileEntry {
                    virtual_path: format!("{virtual_prefix}/{rel_path}"),
                    name: file_name.clone(),
                    root: root_label.to_owned(),
                    size_bytes: meta.len() as f64,
                    modified_at_ms,
                    is_text: is_likely_text_extension(&file_name),
                });
            }
        }
    }
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
fn sync_dir_mirror(src_root: &Path, dst_root: &Path) -> Result<u32, String> {
    if !src_root.is_dir() {
        return Ok(0);
    }
    fs::create_dir_all(dst_root).map_err(|e| {
        format!("workspace.sync:ERR_CREATE_DIR:Cannot create Files App directory: {e}")
    })?;
    let mut expected_rel_files = HashSet::new();
    let mut copied_or_current = 0u32;

    let mut stack = vec![(src_root.to_path_buf(), PathBuf::new())];
    while let Some((src_dir, rel_dir)) = stack.pop() {
        let Ok(read_dir) = fs::read_dir(&src_dir) else {
            continue;
        };
        for entry in read_dir.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            if ft.is_dir() {
                if should_skip_dir_name(&name) {
                    continue;
                }
                stack.push((entry.path(), rel_dir.join(&name)));
            } else if ft.is_file() {
                if name.starts_with('.') {
                    continue;
                }
                let rel_file = rel_dir.join(&name);
                let dst_file = dst_root.join(&rel_file);
                if let Some(parent) = dst_file.parent() {
                    let _ = fs::create_dir_all(parent);
                }
                let needs_copy = match (entry.metadata(), fs::metadata(&dst_file)) {
                    (Ok(src_m), Ok(dst_m)) => {
                        src_m.len() != dst_m.len()
                            || src_m.modified().ok() > dst_m.modified().ok()
                    }
                    _ => true,
                };
                if needs_copy {
                    fs::copy(entry.path(), &dst_file).map_err(|e| {
                        format!(
                            "workspace.sync:ERR_COPY_FILE:Failed to sync {}: {e}",
                            rel_file.display()
                        )
                    })?;
                }
                expected_rel_files.insert(rel_file);
                copied_or_current = copied_or_current.saturating_add(1);
            }
        }
    }

    // Prune stale mirrored files that were deleted from the workspace.
    let mut prune_stack = vec![(dst_root.to_path_buf(), PathBuf::new())];
    while let Some((dst_dir, rel_dir)) = prune_stack.pop() {
        let Ok(read_dir) = fs::read_dir(&dst_dir) else {
            continue;
        };
        for entry in read_dir.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            let rel = rel_dir.join(entry.file_name());
            if ft.is_dir() {
                prune_stack.push((entry.path(), rel));
            } else if ft.is_file() && !expected_rel_files.contains(&rel) {
                let _ = fs::remove_file(entry.path());
            }
        }
    }

    Ok(copied_or_current)
}

#[class]
impl WorkspaceFileHost {
    /// Construct a workspace file host bound to the private `node-compat/files` sandbox.
    pub fn new(sys: System) -> Result<Self, String> {
        let data = sys
            .data_dir
            .as_ref()
            .ok_or("workspace.init:ERR_STORAGE_UNAVAILABLE:Private app storage unavailable")?;
        Ok(Self {
            files_root: data.join("node-compat/files"),
        })
    }

    /// List user files under `/workspace` and `/home/exports`, sorted newest-first.
    pub fn list(&self) -> Result<Vec<WorkspaceFileEntry>, String> {
        let mut entries = Vec::new();
        collect_entries_under(
            &self.files_root.join("workspace"),
            "/workspace",
            "workspace",
            &mut entries,
        );
        collect_entries_under(
            &self.files_root.join("home/exports"),
            "/home/exports",
            "exports",
            &mut entries,
        );
        entries.sort_by(|a, b| {
            b.modified_at_ms
                .partial_cmp(&a.modified_at_ms)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.virtual_path.cmp(&b.virtual_path))
        });
        Ok(entries)
    }

    /// Read a bounded UTF-8 text preview of a file under `/workspace` or `/home/exports`.
    pub fn read_preview(
        &self,
        virtual_path: String,
        max_bytes: Option<u32>,
    ) -> Result<WorkspaceFilePreview, String> {
        let host_path = resolve_safe_host_path(&self.files_root, &virtual_path)?;
        let meta = fs::metadata(&host_path)
            .map_err(|e| format!("workspace.read:ERR_STAT_FAILED:Cannot inspect file: {e}"))?;
        let total_size = meta.len();
        let cap = max_bytes
            .map(|v| (v as usize).clamp(1024, MAX_PREVIEW_BYTES))
            .unwrap_or(DEFAULT_PREVIEW_BYTES);
        let mut file = fs::File::open(&host_path)
            .map_err(|e| format!("workspace.read:ERR_OPEN_FAILED:Cannot open file: {e}"))?;
        let mut buf = Vec::with_capacity(cap.min(total_size as usize));
        file.by_ref()
            .take(cap as u64)
            .read_to_end(&mut buf)
            .map_err(|e| format!("workspace.read:ERR_READ_FAILED:Cannot read file: {e}"))?;
        let is_binary = buf.iter().take(4096).any(|&b| b == 0);
        let content = if is_binary {
            String::new()
        } else {
            String::from_utf8_lossy(&buf).into_owned()
        };
        let name = host_path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| virtual_path.clone());
        Ok(WorkspaceFilePreview {
            virtual_path,
            name,
            content,
            size_bytes: total_size as f64,
            truncated: total_size > buf.len() as u64,
            is_binary,
        })
    }

    /// Mirror `/workspace` and `/home/exports` into the iOS Files App (`Documents/Workspace` & `Documents/Exports`).
    pub fn sync_to_files_app(&self) -> Result<WorkspaceSyncResult, String> {
        #[cfg(target_os = "ios")]
        {
            let Some(docs) = ios::documents_dir() else {
                return Err(
                    "workspace.sync:ERR_DOCUMENTS_UNAVAILABLE:iOS Documents directory unavailable"
                        .into(),
                );
            };
            let mut count = 0u32;
            count = count.saturating_add(sync_dir_mirror(
                &self.files_root.join("workspace"),
                &docs.join("Workspace"),
            )?);
            count = count.saturating_add(sync_dir_mirror(
                &self.files_root.join("home/exports"),
                &docs.join("Exports"),
            )?);
            Ok(WorkspaceSyncResult {
                supported: true,
                synced_count: count,
                destination_label: "Super LOOI / Workspace".into(),
            })
        }
        #[cfg(not(target_os = "ios"))]
        {
            Ok(WorkspaceSyncResult {
                supported: false,
                synced_count: 0,
                destination_label: String::new(),
            })
        }
    }

    /// Present the OS native share sheet (`UIActivityViewController` on iOS) for a workspace file.
    pub async fn share_file(this: Instance<Self>, virtual_path: String) -> NativeShareFileResult {
        let resolved = this.with(|host| resolve_safe_host_path(&host.files_root, &virtual_path));
        let host_path = match resolved {
            Ok(path) => path,
            Err(err) => {
                let mut parts = err.splitn(3, ':');
                let stage = parts.next().unwrap_or("workspace.share.path");
                let code = parts.next().unwrap_or("ERR_INVALID_PATH");
                let reason = parts.next().unwrap_or(&err);
                return NativeShareFileResult::err(stage, code, reason);
            }
        };
        #[cfg(target_os = "ios")]
        {
            ios::share_file(host_path).await
        }
        #[cfg(not(target_os = "ios"))]
        {
            let _ = host_path;
            NativeShareFileResult::err(
                "workspace.share.host",
                "ERR_SHARE_UNAVAILABLE",
                "Native file share sheet is only supported on iOS",
            )
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_reads_mirrors_and_rejects_traversal_outside_workspace() {
        let dir = tempfile::tempdir().unwrap();
        let files_root = dir.path().join("node-compat/files");
        fs::create_dir_all(files_root.join("workspace/notes")).unwrap();
        fs::create_dir_all(files_root.join("home/exports")).unwrap();
        fs::create_dir_all(files_root.join("home/agent")).unwrap();
        fs::write(
            files_root.join("workspace/notes/text-to-sql.md"),
            "# Text-to-SQL Survey\n\n- BIRD\n- Spider\n",
        )
        .unwrap();
        fs::write(
            files_root.join("home/exports/trace-1.json"),
            r#"{"ok":true}"#,
        )
        .unwrap();
        fs::write(files_root.join("home/agent/secret.db"), b"private").unwrap();

        let host = WorkspaceFileHost {
            files_root: files_root.clone(),
        };
        let listed = host.list().unwrap();
        assert_eq!(listed.len(), 2);
        assert!(listed
            .iter()
            .any(|e| e.virtual_path == "/workspace/notes/text-to-sql.md" && e.is_text));
        assert!(listed
            .iter()
            .any(|e| e.virtual_path == "/home/exports/trace-1.json" && e.root == "exports"));

        let preview = host
            .read_preview("/workspace/notes/text-to-sql.md".into(), Some(1024))
            .unwrap();
        assert!(!preview.is_binary);
        assert!(!preview.truncated);
        assert!(preview.content.contains("Text-to-SQL Survey"));

        // Must reject private paths and traversal attempts.
        assert!(host
            .read_preview("/home/agent/secret.db".into(), None)
            .is_err());
        assert!(host
            .read_preview("/workspace/../home/agent/secret.db".into(), None)
            .is_err());

        // Verify incremental mirror & stale pruning for Files App Documents/.
        let docs_ws = dir.path().join("Documents/Workspace");
        let synced = sync_dir_mirror(&files_root.join("workspace"), &docs_ws).unwrap();
        assert_eq!(synced, 1);
        assert!(docs_ws.join("notes/text-to-sql.md").is_file());

        fs::remove_file(files_root.join("workspace/notes/text-to-sql.md")).unwrap();
        let synced_after = sync_dir_mirror(&files_root.join("workspace"), &docs_ws).unwrap();
        assert_eq!(synced_after, 0);
        assert!(!docs_ws.join("notes/text-to-sql.md").exists());
    }
}
