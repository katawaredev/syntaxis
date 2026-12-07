use std::{
    collections::HashSet,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
};

use async_trait::async_trait;
use js_sys::{Array, Object, Reflect, Uint8Array};
use syntaxis_app_contracts::{
    AppError, AppErrorCode, ChangeOrigin, ErrorSource, RetryAdvice, WorkspaceEventBus,
};
use syntaxis_module_files::{
    LocalFolderAccess, LocalFolderPermissionPort, TransferSummary, WorkspaceArchive,
    WorkspaceTransferPort,
};
use syntaxis_workspace::{
    EntryKind, ErrorCode, RelativePath, WorkspaceAvailability, WorkspaceFiles, WorkspaceIcon,
    WorkspaceIconSymbol, WorkspaceId, WorkspaceProfile, WorkspaceRecord, WorkspaceSection,
};
use syntaxis_workspace_browser::{
    BrowserProject, OpfsWorkspaceFiles, ProjectEntry, SavedDirectory, create_project_with_entries,
    local_directory_picker_supported, open_local_project, restore_local_directory,
    set_private_workspace,
};

use wasm_bindgen::{JsCast, JsValue, prelude::wasm_bindgen};

use crate::bridge::{BrowserBridge, ensure_bridge};
use crate::workspaces::registered_workspace;

// Typed bindings keep archive bytes as Uint8Array values. Sending Vec<u8>
// through document::eval would serialize every byte as a JSON number.
#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(catch, js_namespace = SyntaxisBrowserArchive, js_name = exportZip)]
    fn export_zip(entries: &Array) -> Result<Uint8Array, JsValue>;
    #[wasm_bindgen(catch, js_namespace = SyntaxisBrowserArchive, js_name = importZip)]
    fn import_zip(bytes: &Uint8Array) -> Result<Array, JsValue>;
}

const MAX_ARCHIVE_FILES: usize = 10_000;
const MAX_ARCHIVE_FILE_BYTES: u64 = 8 * 1024 * 1024;
pub(super) const MAX_ARCHIVE_WORKSPACE_BYTES: u64 = 32 * 1024 * 1024;

#[derive(Clone)]
pub struct BrowserWorkspaceTransfer {
    events: WorkspaceEventBus,
    generation: Arc<AtomicU64>,
}

impl BrowserWorkspaceTransfer {
    pub fn new(events: WorkspaceEventBus) -> Self {
        Self {
            events,
            generation: Arc::new(AtomicU64::new(0)),
        }
    }

    fn begin(&self) -> u64 {
        self.generation
            .fetch_add(1, Ordering::Relaxed)
            .saturating_add(1)
    }

    fn check(&self, generation: u64) -> Result<(), AppError> {
        if self.generation.load(Ordering::Relaxed) == generation {
            Ok(())
        } else {
            Err(transfer_error(
                AppErrorCode::Cancelled,
                "The archive operation was cancelled.",
            ))
        }
    }
}

#[derive(Clone, Debug)]
struct ArchiveEntry {
    path: String,
    directory: bool,
    content: Vec<u8>,
}

impl ArchiveEntry {
    fn to_js(&self) -> Result<JsValue, JsValue> {
        let object = Object::new();
        Reflect::set(&object, &"path".into(), &JsValue::from_str(&self.path))?;
        Reflect::set(
            &object,
            &"directory".into(),
            &JsValue::from_bool(self.directory),
        )?;
        Reflect::set(
            &object,
            &"content".into(),
            &Uint8Array::from(self.content.as_slice()),
        )?;
        Ok(object.into())
    }

    fn from_js(value: &JsValue) -> Option<Self> {
        let field = |name: &str| Reflect::get(value, &JsValue::from_str(name)).ok();
        Some(Self {
            path: field("path")?.as_string()?,
            directory: field("directory")?.as_bool().unwrap_or(false),
            content: field("content")?
                .dyn_into::<Uint8Array>()
                .ok()
                .map_or_else(Vec::new, |content| content.to_vec()),
        })
    }
}

fn archive_bridge_error(code: AppErrorCode, error: &JsValue) -> AppError {
    let message = error.dyn_ref::<js_sys::Error>().map_or_else(
        || {
            error
                .as_string()
                .unwrap_or_else(|| "The ZIP archive operation failed.".to_owned())
        },
        |error| error.message().into(),
    );
    transfer_error(code, message)
}

#[async_trait(?Send)]
impl WorkspaceTransferPort for BrowserWorkspaceTransfer {
    fn cancel(&self) -> Result<(), AppError> {
        self.generation.fetch_add(1, Ordering::Relaxed);
        Ok(())
    }

    async fn import_archive(
        &self,
        workspace: &WorkspaceRecord,
        bytes: Vec<u8>,
    ) -> Result<TransferSummary, AppError> {
        let generation = self.begin();
        let entries = read_archive(bytes).await?;
        self.check(generation)?;
        let applied = apply_archive_entries(
            &OpfsWorkspaceFiles,
            workspace,
            entries,
            &self.generation,
            generation,
        )
        .await;
        if applied.is_err() {
            // Validation failures do not mutate the workspace, but an I/O failure or
            // cancellation can happen after some entries were written. A resync is
            // intentionally cheap here and keeps open buffers/explorer state honest.
            self.events
                .publish_resync(workspace.id.clone(), None, ChangeOrigin::Files);
        }
        let summary = applied?;
        self.check(generation)?;
        self.events
            .publish_resync(workspace.id.clone(), None, ChangeOrigin::Files);
        Ok(summary)
    }

    async fn export_archive(
        &self,
        workspace: &WorkspaceRecord,
    ) -> Result<WorkspaceArchive, AppError> {
        let (bytes, _) = self.build_zip(workspace).await?;
        Ok(WorkspaceArchive {
            filename: format!("{}.zip", workspace.slug),
            bytes: bytes.to_vec(),
        })
    }

    async fn download_archive(
        &self,
        workspace: &WorkspaceRecord,
    ) -> Result<TransferSummary, AppError> {
        let (bytes, entries) = self.build_zip(workspace).await?;
        save_download(&bytes, &format!("{}.zip", workspace.slug))
            .map_err(|error| archive_bridge_error(AppErrorCode::Internal, &error))?;
        Ok(TransferSummary {
            entries,
            bytes: u64::from(bytes.length()),
        })
    }
}

impl BrowserWorkspaceTransfer {
    /// Builds the workspace ZIP and counts its files.
    async fn build_zip(
        &self,
        workspace: &WorkspaceRecord,
    ) -> Result<(Uint8Array, usize), AppError> {
        let generation = self.begin();
        let entries =
            collect_archive_entries(&OpfsWorkspaceFiles, workspace, &self.generation, generation)
                .await?;
        self.check(generation)?;
        ensure_bridge(BrowserBridge::Archive)
            .await
            .map_err(|message| transfer_error(AppErrorCode::Offline, message))?;
        let input = Array::new();
        for entry in &entries {
            input.push(
                &entry
                    .to_js()
                    .map_err(|error| archive_bridge_error(AppErrorCode::Internal, &error))?,
            );
        }
        let bytes = export_zip(&input)
            .map_err(|error| archive_bridge_error(AppErrorCode::Internal, &error))?;
        self.check(generation)?;
        let files = entries.iter().filter(|entry| !entry.directory).count();
        Ok((bytes, files))
    }
}

/// Saves bytes through the browser's download flow.
fn save_download(bytes: &Uint8Array, filename: &str) -> Result<(), JsValue> {
    let options = web_sys::BlobPropertyBag::new();
    options.set_type("application/zip");
    let blob = web_sys::Blob::new_with_u8_array_sequence_and_options(&Array::of1(bytes), &options)?;
    let url = web_sys::Url::create_object_url_with_blob(&blob)?;
    let window = web_sys::window().ok_or_else(|| JsValue::from_str("The page is unavailable."))?;
    let document = window
        .document()
        .ok_or_else(|| JsValue::from_str("The page is unavailable."))?;
    let link = document
        .create_element("a")?
        .dyn_into::<web_sys::HtmlAnchorElement>()?;
    link.set_href(&url);
    link.set_download(filename);
    link.set_hidden(true);
    // Firefox only follows a download link that is in the document.
    let body = document
        .body()
        .ok_or_else(|| JsValue::from_str("The page is unavailable."))?;
    body.append_child(&link)?;
    link.click();
    link.remove();
    // Safari reads the blob after the click returns, so revoke it later.
    let revoke = wasm_bindgen::closure::Closure::once_into_js(move || {
        let _ = web_sys::Url::revoke_object_url(&url);
    });
    window.set_timeout_with_callback_and_timeout_and_arguments_0(revoke.unchecked_ref(), 60_000)?;
    Ok(())
}

pub(super) async fn create_archive_project(
    name: &str,
    bytes: Vec<u8>,
) -> Result<BrowserProject, AppError> {
    let (entries, _) = normalize_archive_entries(read_archive(bytes).await?)?;
    create_project_with_entries(name, entries)
        .await
        .map_err(AppError::from)
}

async fn read_archive(bytes: Vec<u8>) -> Result<Vec<ArchiveEntry>, AppError> {
    if bytes.len() as u64 > MAX_ARCHIVE_WORKSPACE_BYTES {
        return Err(transfer_error(
            AppErrorCode::TooLarge,
            "The ZIP file exceeds the 32 MiB limit.",
        ));
    }
    ensure_bridge(BrowserBridge::Archive)
        .await
        .map_err(|message| transfer_error(AppErrorCode::Offline, message))?;
    let input = Uint8Array::from(bytes.as_slice());
    drop(bytes);
    let output = import_zip(&input)
        .map_err(|error| archive_bridge_error(AppErrorCode::InvalidInput, &error))?;
    output
        .iter()
        .map(|value| {
            ArchiveEntry::from_js(&value).ok_or_else(|| {
                transfer_error(
                    AppErrorCode::Internal,
                    "The ZIP archive bridge returned invalid data.",
                )
            })
        })
        .collect()
}

async fn collect_archive_entries(
    files: &OpfsWorkspaceFiles,
    workspace: &WorkspaceRecord,
    cancellation: &AtomicU64,
    generation: u64,
) -> Result<Vec<ArchiveEntry>, AppError> {
    let mut pending = vec![RelativePath::root()];
    let mut entries = Vec::new();
    let mut total_bytes = 0_u64;
    while let Some(directory) = pending.pop() {
        check_generation(cancellation, generation)?;
        let listed = files
            .list(workspace, &directory)
            .await
            .map_err(AppError::from)?;
        for entry in listed {
            check_generation(cancellation, generation)?;
            if reserved_path(entry.path.as_str()) || dependency_directory(&entry) {
                continue;
            }
            if entries.len() >= MAX_ARCHIVE_FILES {
                return Err(transfer_error(
                    AppErrorCode::TooLarge,
                    "The workspace contains too many entries for a ZIP export.",
                ));
            }
            match entry.kind {
                EntryKind::Directory => {
                    entries.push(ArchiveEntry {
                        path: format!("{}/", entry.path.as_str()),
                        directory: true,
                        content: Vec::new(),
                    });
                    pending.push(entry.path);
                }
                EntryKind::File => {
                    if entry.size > MAX_ARCHIVE_FILE_BYTES {
                        return Err(transfer_error(
                            AppErrorCode::TooLarge,
                            format!(
                                "{} exceeds the 8 MiB ZIP export file limit.",
                                entry.path.as_str()
                            ),
                        ));
                    }
                    let file = files
                        .read_binary(workspace, &entry.path, MAX_ARCHIVE_FILE_BYTES)
                        .await
                        .map_err(AppError::from)?;
                    total_bytes = total_bytes
                        .saturating_add(u64::try_from(file.content.len()).unwrap_or(u64::MAX));
                    if total_bytes > MAX_ARCHIVE_WORKSPACE_BYTES {
                        return Err(transfer_error(
                            AppErrorCode::TooLarge,
                            "The workspace exceeds the 32 MiB ZIP export limit.",
                        ));
                    }
                    entries.push(ArchiveEntry {
                        path: entry.path.as_str().to_owned(),
                        directory: false,
                        content: file.content,
                    });
                }
                EntryKind::Symlink => {}
            }
        }
    }
    entries.sort_by(|left, right| left.path.cmp(&right.path));
    Ok(entries)
}

#[async_trait(?Send)]
impl LocalFolderPermissionPort for BrowserWorkspaceTransfer {
    fn picker_supported(&self) -> bool {
        local_directory_picker_supported()
    }

    async fn select(&self) -> Result<WorkspaceRecord, AppError> {
        open_local_project()
            .await
            .map_err(AppError::from)?
            .map(registered_workspace)
            .ok_or_else(|| {
                transfer_error(AppErrorCode::Cancelled, "Folder selection was cancelled.")
            })
    }

    async fn restore(&self, request_access: bool) -> Result<LocalFolderAccess, AppError> {
        restore_local_directory(request_access)
            .await
            .map(|saved| match saved {
                SavedDirectory::Active(name) => LocalFolderAccess::Active { name },
                SavedDirectory::NeedsPermission(name) => {
                    LocalFolderAccess::PermissionRequired { name }
                }
                SavedDirectory::Missing => LocalFolderAccess::Missing,
            })
            .map_err(AppError::from)
    }

    fn use_private_storage(&self) -> WorkspaceRecord {
        set_private_workspace();
        browser_workspace("browser".into(), "Browser workspace".into())
    }
}

fn normalize_archive_entries(
    entries: Vec<ArchiveEntry>,
) -> Result<(Vec<ProjectEntry>, u64), AppError> {
    if entries.len() > MAX_ARCHIVE_FILES {
        return Err(transfer_error(
            AppErrorCode::TooLarge,
            "The ZIP contains too many entries.",
        ));
    }
    let mut seen = HashSet::new();
    let mut normalized = Vec::with_capacity(entries.len());
    let mut total_bytes = 0_u64;
    for entry in entries {
        let path =
            RelativePath::try_from(entry.path.trim_end_matches('/').to_owned()).map_err(|_| {
                transfer_error(
                    AppErrorCode::InvalidInput,
                    format!("The ZIP contains an invalid path: {}", entry.path),
                )
            })?;
        if path.is_root() || reserved_path(path.as_str()) || !seen.insert(path.as_str().to_owned())
        {
            return Err(transfer_error(
                AppErrorCode::InvalidInput,
                format!(
                    "The ZIP contains a reserved, duplicate, or root path: {}",
                    entry.path
                ),
            ));
        }
        let size = u64::try_from(entry.content.len()).unwrap_or(u64::MAX);
        if size > MAX_ARCHIVE_FILE_BYTES
            || total_bytes.saturating_add(size) > MAX_ARCHIVE_WORKSPACE_BYTES
        {
            return Err(transfer_error(
                AppErrorCode::TooLarge,
                "The ZIP exceeds the 8 MiB file or 32 MiB workspace limit.",
            ));
        }
        total_bytes = total_bytes.saturating_add(size);
        normalized.push(ProjectEntry {
            path,
            content: (!entry.directory).then_some(entry.content),
        });
    }
    normalized.sort_by_key(|entry| {
        (
            entry.content.is_some(),
            entry.path.as_str().matches('/').count(),
        )
    });
    Ok((normalized, total_bytes))
}

async fn apply_archive_entries(
    files: &OpfsWorkspaceFiles,
    workspace: &WorkspaceRecord,
    entries: Vec<ArchiveEntry>,
    cancellation: &AtomicU64,
    generation: u64,
) -> Result<TransferSummary, AppError> {
    check_generation(cancellation, generation)?;
    let (entries, total_bytes) = normalize_archive_entries(entries)?;
    for entry in &entries {
        check_generation(cancellation, generation)?;
        if files.stat(workspace, &entry.path).await.is_ok() {
            return Err(transfer_error(
                AppErrorCode::Conflict,
                format!("The destination already exists: {}", entry.path.as_str()),
            ));
        }
    }
    for entry in &entries {
        check_generation(cancellation, generation)?;
        ensure_parent(files, workspace, &entry.path).await?;
        if let Some(content) = &entry.content {
            files
                .write_binary(workspace, &entry.path, content, MAX_ARCHIVE_FILE_BYTES)
                .await
                .map_err(AppError::from)?;
        } else {
            files
                .create_directory(workspace, &entry.path)
                .await
                .map_err(AppError::from)?;
        }
    }
    Ok(TransferSummary {
        entries: entries.len(),
        bytes: total_bytes,
    })
}

fn check_generation(cancellation: &AtomicU64, generation: u64) -> Result<(), AppError> {
    if cancellation.load(Ordering::Relaxed) == generation {
        Ok(())
    } else {
        Err(transfer_error(
            AppErrorCode::Cancelled,
            "The archive operation was cancelled.",
        ))
    }
}

async fn ensure_parent(
    files: &OpfsWorkspaceFiles,
    workspace: &WorkspaceRecord,
    path: &RelativePath,
) -> Result<(), AppError> {
    let mut segments = path.as_str().split('/').collect::<Vec<_>>();
    segments.pop();
    let mut current = String::new();
    for segment in segments {
        if !current.is_empty() {
            current.push('/');
        }
        current.push_str(segment);
        let parent = RelativePath::try_from(current.clone()).map_err(AppError::from)?;
        match files.stat(workspace, &parent).await {
            Ok(entry) if entry.kind == EntryKind::Directory => {}
            Ok(_) => {
                return Err(transfer_error(
                    AppErrorCode::Conflict,
                    format!("A ZIP parent is not a directory: {current}"),
                ));
            }
            Err(error) if error.code == ErrorCode::NotFound => {
                files
                    .create_directory(workspace, &parent)
                    .await
                    .map_err(AppError::from)?;
            }
            Err(error) => return Err(AppError::from(error)),
        }
    }
    Ok(())
}

fn reserved_path(path: &str) -> bool {
    path == ".git" || path.starts_with(".git/")
}

/// Installed packages are rebuilt from the manifest and would exceed the export limits.
fn dependency_directory(entry: &syntaxis_workspace::FileEntry) -> bool {
    entry.kind == EntryKind::Directory && entry.name == "node_modules"
}

fn browser_workspace(slug: String, name: String) -> WorkspaceRecord {
    WorkspaceRecord {
        id: WorkspaceId::new("browser-opfs"),
        slug,
        name,
        root: "opfs://syntaxis-browser".into(),
        icon: WorkspaceIcon::Symbol {
            name: WorkspaceIconSymbol::Folder,
        },
        profile: WorkspaceProfile::default(),
        registered_at_unix_ms: 0,
        last_opened_unix_ms: 0,
        last_section: WorkspaceSection::Files,
        availability: WorkspaceAvailability::Available,
    }
}

fn transfer_error(code: AppErrorCode, message: impl Into<String>) -> AppError {
    let retry = match code {
        AppErrorCode::Internal | AppErrorCode::Offline => RetryAdvice::Backoff,
        AppErrorCode::Conflict | AppErrorCode::PermissionDenied => RetryAdvice::AfterUserAction,
        _ => RetryAdvice::Never,
    };
    AppError::new(code, message, retry, ErrorSource::Files)
}
