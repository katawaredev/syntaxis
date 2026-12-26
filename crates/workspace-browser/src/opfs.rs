use crate::storage::{load_directory, save_directory};
use async_trait::async_trait;
use js_sys::{Promise, Reflect, Uint8Array};
use std::cell::RefCell;
use syntaxis_workspace::{
    BinaryFile, EntryKind, ErrorCode, FileEntry, FileVersion, RelativePath, TextFile,
    WorkspaceError, WorkspaceFiles, WorkspaceRecord, WorkspaceResult,
};
use wasm_bindgen::{JsCast, JsValue, prelude::wasm_bindgen};
use wasm_bindgen_futures::JsFuture;
use web_sys::{
    Blob, File, FileSystemDirectoryHandle, FileSystemFileHandle, FileSystemGetDirectoryOptions,
    FileSystemGetFileOptions, FileSystemHandle, FileSystemHandleKind, FileSystemRemoveOptions,
    FileSystemWritableFileStream, WritableStream,
};
thread_local! {
    static LOCAL_ROOT: RefCell<Option<FileSystemDirectoryHandle>> = const {
        RefCell::new(None)
    };
}
const ACTIVE_ROOT_PROPERTY: &str = "__SYNTAXIS_BROWSER_WORKSPACE_ROOT__";
const PRIVATE_REPOSITORIES: &str = ".syntaxis-repositories";
#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(extends = web_sys::Window, js_name = Window)]
    type DirectoryPickerWindow;
    #[wasm_bindgen(catch, method, js_name = showDirectoryPicker)]
    fn show_directory_picker(
        window: &DirectoryPickerWindow,
        options: &JsValue,
    ) -> Result<Promise, JsValue>;
    #[wasm_bindgen(extends = FileSystemHandle, js_name = FileSystemHandle)]
    type PermissionFileSystemHandle;
    #[wasm_bindgen(catch, method, js_name = queryPermission)]
    fn query_permission(
        handle: &PermissionFileSystemHandle,
        descriptor: &JsValue,
    ) -> Result<Promise, JsValue>;
    #[wasm_bindgen(catch, method, js_name = requestPermission)]
    fn request_permission(
        handle: &PermissionFileSystemHandle,
        descriptor: &JsValue,
    ) -> Result<Promise, JsValue>;
    #[wasm_bindgen(catch, method, js_name = remove)]
    fn remove_handle(
        handle: &PermissionFileSystemHandle,
        options: &FileSystemRemoveOptions,
    ) -> Result<Promise, JsValue>;
    #[wasm_bindgen(extends = FileSystemHandle, js_name = FileSystemHandle)]
    type MovableHandle;
    // move() is missing in some browsers and for some handle kinds; a catching
    // binding reports that as an error so the caller can copy instead.
    #[wasm_bindgen(catch, method, js_name = move)]
    fn move_to(
        handle: &MovableHandle,
        destination: &FileSystemDirectoryHandle,
        name: &str,
    ) -> Result<Promise, JsValue>;
    #[wasm_bindgen(extends = FileSystemFileHandle, js_name = FileSystemFileHandle)]
    type WritableFileHandle;
    // Safari before 26 has no createWritable(). A catching binding turns the
    // missing method into an error instead of a JavaScript exception in WASM.
    #[wasm_bindgen(catch, method, js_name = createWritable)]
    fn create_writable(handle: &WritableFileHandle) -> Result<Promise, JsValue>;
}
/// State of a local directory handle restored from browser storage.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum SavedDirectory {
    /// No directory handle has been saved.
    Missing,
    /// A handle exists but the browser requires a user gesture to restore access.
    NeedsPermission(String),
    /// The saved directory is active.
    Active(String),
}
/// Result of selecting a local directory.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SelectedDirectory {
    /// The display name of the selected directory.
    pub name: String,
    /// A warning when the directory could not be persisted for a later reload.
    pub persistence_warning: Option<String>,
}
/// Workspace file operations backed by the browser's Origin Private File System.
///
/// This is intentionally a zero-sized adapter. Browser handles never enter Rust
/// application state and are reacquired for each operation, keeping the shared
/// `WorkspaceFiles` boundary platform-neutral. Each operation resolves the active
/// project root once, so switching projects cannot redirect the rest of it.
#[derive(Clone, Copy, Debug, Default)]
pub struct OpfsWorkspaceFiles;
/// Returns whether this browser exposes the user-visible directory picker.
pub fn local_directory_picker_supported() -> bool {
    web_sys::window().is_some_and(|window| {
        Reflect::get(window.as_ref(), &JsValue::from_str("showDirectoryPicker"))
            .is_ok_and(|value| value.is_function())
    })
}

/// Reports whether the browser can delete a picked folder using its own handle.
#[must_use]
pub fn local_directory_removal_supported() -> bool {
    Reflect::get(&js_sys::global(), &JsValue::from_str("FileSystemHandle"))
        .and_then(|constructor| Reflect::get(&constructor, &JsValue::from_str("prototype")))
        .and_then(|prototype| Reflect::get(&prototype, &JsValue::from_str("remove")))
        .is_ok_and(|remove| remove.is_function())
}

pub(crate) async fn remove_local_directory(
    directory: &FileSystemDirectoryHandle,
) -> WorkspaceResult<()> {
    let context = "Could not delete the device folder";
    let handle = directory.unchecked_ref::<PermissionFileSystemHandle>();
    let options = FileSystemRemoveOptions::new();
    options.set_recursive(true);
    let removal = handle
        .remove_handle(&options)
        .map_err(|error| browser_error(context, error))?;
    match JsFuture::from(removal).await {
        Ok(_) => Ok(()),
        Err(error) => {
            let error = browser_error(context, error);
            if error.code == ErrorCode::NotFound {
                Ok(())
            } else {
                Err(error)
            }
        }
    }
}
/// Prompts for a local directory and makes it the active workspace root.
///
/// The browser call is made directly through a Rust `wasm-bindgen` declaration;
/// no JavaScript adapter is involved.
///
/// # Errors
///
/// Returns an unavailable error when the picker is unsupported, rejected, or
/// dismissed by the user.
pub async fn select_local_directory() -> WorkspaceResult<SelectedDirectory> {
    let directory = pick_directory(false)
        .await?
        .ok_or_else(|| not_available("Folder selection was cancelled."))?;
    let name = directory.unchecked_ref::<FileSystemHandle>().name();
    let persistence_warning = save_directory(&directory).await.err().map(|error| {
        format!(
            "Could not remember this folder for the next visit: {}",
            error.message,
        )
    });
    set_active_root(Some(directory));
    Ok(SelectedDirectory {
        name,
        persistence_warning,
    })
}

pub(crate) async fn pick_directory(
    read_write: bool,
) -> WorkspaceResult<Option<FileSystemDirectoryHandle>> {
    let window = web_sys::window().ok_or_else(|| not_available("A browser window is required."))?;
    let options = if read_write {
        permission_descriptor()?
    } else {
        JsValue::UNDEFINED
    };
    let promise = window
        .unchecked_ref::<DirectoryPickerWindow>()
        .show_directory_picker(&options)
        .map_err(|error| browser_error("Could not open the folder picker", error))?;
    match JsFuture::from(promise).await {
        Ok(directory) => Ok(Some(directory.unchecked_into())),
        Err(error) => {
            let name = Reflect::get(&error, &JsValue::from_str("name"))
                .ok()
                .and_then(|name| name.as_string());
            if name.as_deref() == Some("AbortError") {
                Ok(None)
            } else {
                Err(browser_error("Could not select a folder", error))
            }
        }
    }
}
/// Restores the last selected local directory from `IndexedDB`.
///
/// Set `request_access` only in response to a user gesture. Browsers generally
/// reject permission prompts initiated during application startup.
///
/// # Errors
///
/// Returns an unavailable error when browser storage or the permission API
/// cannot be accessed.
pub async fn restore_local_directory(request_access: bool) -> WorkspaceResult<SavedDirectory> {
    if let Some(directory) = LOCAL_ROOT.with(|root| root.borrow().clone()) {
        let name = directory.unchecked_ref::<FileSystemHandle>().name();
        return Ok(SavedDirectory::Active(name));
    }
    let Some(directory) = load_directory().await? else {
        return Ok(SavedDirectory::Missing);
    };
    let name = directory.unchecked_ref::<FileSystemHandle>().name();
    if directory_permission(&directory, request_access).await? {
        set_active_root(Some(directory));
        Ok(SavedDirectory::Active(name))
    } else {
        Ok(SavedDirectory::NeedsPermission(name))
    }
}

pub(crate) async fn directory_permission(
    directory: &FileSystemDirectoryHandle,
    request_access: bool,
) -> WorkspaceResult<bool> {
    let descriptor = permission_descriptor()?;
    let handle = directory.unchecked_ref::<PermissionFileSystemHandle>();
    let promise = if request_access {
        handle
            .request_permission(&descriptor)
            .map_err(|error| browser_error("Could not request folder access", error))?
    } else {
        handle
            .query_permission(&descriptor)
            .map_err(|error| browser_error("Could not inspect folder access", error))?
    };
    let permission = JsFuture::from(promise)
        .await
        .map_err(|error| browser_error("Could not inspect folder access", error))?
        .as_string()
        .unwrap_or_default();
    Ok(permission == "granted")
}
/// Switches the adapter back to its origin-private browser workspace.
pub fn set_private_workspace() {
    set_active_root(None);
}

/// Opens a completed Git clone in private storage without changing the saved local folder.
pub async fn select_private_project(name: &str) -> WorkspaceResult<()> {
    let directory = private_git_project_directory(name).await?;
    if !is_completed_clone(&directory).await? {
        return Err(WorkspaceError::new(
            ErrorCode::NotFound,
            "This browser Git project is unavailable.",
        ));
    }
    set_active_root(Some(directory));
    Ok(())
}

/// Lists completed browser-private clones without loading the Git runtime.
/// # Errors
/// Returns an error if browser storage cannot be read.
pub async fn list_private_git_projects() -> WorkspaceResult<Vec<String>> {
    let root = private_storage_root().await?;
    let projects = match get_directory_handle(&root, PRIVATE_REPOSITORIES, false).await {
        Err(error) if error.code == ErrorCode::NotFound => return Ok(Vec::new()),
        result => result?,
    };
    let iterator = projects.values();
    let mut names = Vec::new();
    loop {
        let next = iterator
            .next()
            .map_err(|error| browser_error("Could not enumerate browser clones", error))?;
        let entry = JsFuture::from(next)
            .await
            .map_err(|error| browser_error("Could not enumerate browser clones", error))?;
        let property = |key: &str| {
            Reflect::get(&entry, &JsValue::from_str(key))
                .map_err(|error| browser_error("Could not read a browser clone", error))
        };
        if property("done")?.as_bool() == Some(true) {
            break;
        }
        let handle = property("value")?.unchecked_into::<FileSystemHandle>();
        if handle.kind() == FileSystemHandleKind::Directory
            && is_completed_clone(handle.unchecked_ref()).await?
        {
            names.push(handle.name());
        }
    }
    names.sort();
    Ok(names)
}

async fn is_completed_clone(directory: &FileSystemDirectoryHandle) -> WorkspaceResult<bool> {
    let marker = async {
        let git = get_directory_handle(directory, ".git", false).await?;
        get_file_handle(&git, "syntaxis-complete", false).await
    };
    match marker.await {
        Ok(_) => Ok(true),
        Err(error) if matches!(error.code, ErrorCode::NotFound | ErrorCode::InvalidPath) => {
            Ok(false)
        }
        Err(error) => Err(error),
    }
}

/// Resolves a browser-private clone without making it the active workspace.
///
/// # Errors
/// Returns an error if the named clone cannot be accessed.
pub async fn private_git_project_directory(
    name: &str,
) -> WorkspaceResult<FileSystemDirectoryHandle> {
    if name.is_empty() || name.contains(['/', '\\']) || name == "." || name == ".." {
        return Err(not_available("Invalid browser project name."));
    }
    let root = private_storage_root().await?;
    let projects = get_directory_handle(&root, PRIVATE_REPOSITORIES, false).await?;
    get_directory_handle(&projects, name, false).await
}

/// Deletes a clone's directory from browser storage.
///
/// # Errors
/// Returns an error if the folder changed or could not be deleted.
pub async fn delete_private_git_project(
    name: &str,
    directory: &FileSystemDirectoryHandle,
) -> WorkspaceResult<()> {
    remove_private_directory(PRIVATE_REPOSITORIES, name, directory).await
}

pub(crate) async fn remove_private_directory(
    namespace: &str,
    name: &str,
    expected: &FileSystemDirectoryHandle,
) -> WorkspaceResult<()> {
    let root = private_storage_root().await?;
    let parent = match get_directory_handle(&root, namespace, false).await {
        Err(error) if error.code == ErrorCode::NotFound => return Ok(()),
        result => result?,
    };
    let directory = match get_directory_handle(&parent, name, false).await {
        Err(error) if error.code == ErrorCode::NotFound => return Ok(()),
        result => result?,
    };
    let handle = directory.unchecked_ref::<FileSystemHandle>();
    let matches = JsFuture::from(handle.is_same_entry(expected.unchecked_ref()))
        .await
        .map_err(|error| browser_error("Could not verify the stored project folder", error))?;
    if matches.as_bool() != Some(true) {
        return Err(WorkspaceError::new(
            ErrorCode::Conflict,
            "The browser project folder changed. Refresh recent projects and try again.",
        ));
    }
    let options = FileSystemRemoveOptions::new();
    options.set_recursive(true);
    JsFuture::from(parent.remove_entry_with_options(name, &options))
        .await
        .map_err(|error| browser_error("Could not delete the browser project folder", error))?;
    Ok(())
}

pub(crate) fn set_active_root(directory: Option<FileSystemDirectoryHandle>) {
    LOCAL_ROOT.with(|root| root.replace(directory.clone()));
    let value = directory.map_or(JsValue::UNDEFINED, JsValue::from);
    let _ = Reflect::set(
        &js_sys::global(),
        &JsValue::from_str(ACTIVE_ROOT_PROPERTY),
        &value,
    );
    if let (Some(window), Ok(event)) = (
        web_sys::window(),
        web_sys::Event::new("syntaxis-workspace-root-changed"),
    ) {
        let _ = window.dispatch_event(&event);
    }
}
#[async_trait(?Send)]
impl WorkspaceFiles for OpfsWorkspaceFiles {
    async fn list(
        &self,
        _workspace: &WorkspaceRecord,
        path: &RelativePath,
    ) -> WorkspaceResult<Vec<FileEntry>> {
        let directory = resolve_directory(&opfs_root().await?, path).await?;
        let iterator = directory.values();
        let mut entries = Vec::new();
        loop {
            let next = iterator
                .next()
                .map_err(|error| browser_error("Could not enumerate the workspace", error))?;
            let result = JsFuture::from(next)
                .await
                .map_err(|error| browser_error("Could not enumerate the workspace", error))?;
            let done = Reflect::get(&result, &JsValue::from_str("done"))
                .ok()
                .and_then(|value| value.as_bool())
                .unwrap_or(false);
            if done {
                break;
            }
            let handle = Reflect::get(&result, &JsValue::from_str("value"))
                .map_err(|error| browser_error("Could not read a directory entry", error))?
                .unchecked_into::<FileSystemHandle>();
            match entry_from_handle(path, handle).await {
                Ok(entry) => entries.push(entry),
                // Guest processes can delete files while the explorer lists them.
                Err(error) if error.code == ErrorCode::NotFound => {}
                Err(error) => return Err(error),
            }
        }
        entries.sort_by(|left, right| {
            entry_rank(left.kind)
                .cmp(&entry_rank(right.kind))
                .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
        });
        Ok(entries)
    }
    async fn stat(
        &self,
        _workspace: &WorkspaceRecord,
        path: &RelativePath,
    ) -> WorkspaceResult<FileEntry> {
        if path.is_root() {
            return Ok(FileEntry {
                path: RelativePath::root(),
                name: "Syntaxis Browser".into(),
                kind: EntryKind::Directory,
                size: 0,
                version: None,
            });
        }
        let (parent, name) = resolve_parent(&opfs_root().await?, path).await?;
        if let Ok(handle) = get_file_handle(&parent, &name, false).await {
            return entry_from_file_handle(path.clone(), name, handle).await;
        }
        get_directory_handle(&parent, &name, false).await?;
        Ok(FileEntry {
            path: path.clone(),
            name,
            kind: EntryKind::Directory,
            size: 0,
            version: None,
        })
    }
    async fn read_text(
        &self,
        _workspace: &WorkspaceRecord,
        path: &RelativePath,
        max_bytes: u64,
    ) -> WorkspaceResult<TextFile> {
        // Blob.text() replaces invalid UTF-8 and drops a BOM, so saving such a
        // document would rewrite its bytes. Decode strictly, as the server does,
        // so binary and non-UTF-8 files open as unsupported instead.
        let BinaryFile { content, version } =
            read_binary_file(open_file(&opfs_root().await?, path).await?, max_bytes).await?;
        let content = String::from_utf8(content).map_err(|_| {
            WorkspaceError::new(
                ErrorCode::UnsupportedEncoding,
                "The file is not valid UTF-8 text.",
            )
        })?;
        Ok(TextFile { content, version })
    }
    async fn read_binary(
        &self,
        _workspace: &WorkspaceRecord,
        path: &RelativePath,
        max_bytes: u64,
    ) -> WorkspaceResult<BinaryFile> {
        read_binary_file(open_file(&opfs_root().await?, path).await?, max_bytes).await
    }
    async fn create_file(
        &self,
        _workspace: &WorkspaceRecord,
        path: &RelativePath,
    ) -> WorkspaceResult<FileEntry> {
        let (parent, name) = resolve_parent(&opfs_root().await?, path).await?;
        let handle = get_file_handle(&parent, &name, true).await?;
        entry_from_file_handle(path.clone(), name, handle).await
    }
    async fn create_directory(
        &self,
        _workspace: &WorkspaceRecord,
        path: &RelativePath,
    ) -> WorkspaceResult<FileEntry> {
        let (parent, name) = resolve_parent(&opfs_root().await?, path).await?;
        get_directory_handle(&parent, &name, true).await?;
        Ok(FileEntry {
            path: path.clone(),
            name,
            kind: EntryKind::Directory,
            size: 0,
            version: None,
        })
    }
    async fn copy(
        &self,
        _workspace: &WorkspaceRecord,
        source: &RelativePath,
        destination: &RelativePath,
    ) -> WorkspaceResult<()> {
        copy_entry(&opfs_root().await?, source, destination).await
    }
    async fn move_entry(
        &self,
        _workspace: &WorkspaceRecord,
        source: &RelativePath,
        destination: &RelativePath,
    ) -> WorkspaceResult<()> {
        move_entry(&opfs_root().await?, source, destination).await
    }
    async fn delete(
        &self,
        _workspace: &WorkspaceRecord,
        path: &RelativePath,
    ) -> WorkspaceResult<()> {
        delete_entry(&opfs_root().await?, path).await
    }
    async fn write_text(
        &self,
        _workspace: &WorkspaceRecord,
        path: &RelativePath,
        content: &str,
        expected: Option<&FileVersion>,
        max_bytes: u64,
    ) -> WorkspaceResult<FileVersion> {
        let length = u64::try_from(content.len()).unwrap_or(u64::MAX);
        ensure_size(length, max_bytes)?;
        write_file(&opfs_root().await?, path, content.as_bytes(), expected).await
    }
    async fn save_text(
        &self,
        _workspace: &WorkspaceRecord,
        path: &RelativePath,
        content: &str,
        baseline: &TextFile,
        max_bytes: u64,
    ) -> WorkspaceResult<FileVersion> {
        ensure_size(u64::try_from(content.len()).unwrap_or(u64::MAX), max_bytes)?;
        let (parent, name) = resolve_parent(&opfs_root().await?, path).await?;
        let handle = get_file_handle(&parent, &name, false).await?;
        write_file_to_handle(&handle, content.as_bytes(), Some(baseline)).await?;
        file_version(&file_from_handle(&handle).await?)
    }

    async fn write_binary(
        &self,
        _workspace: &WorkspaceRecord,
        path: &RelativePath,
        content: &[u8],
        max_bytes: u64,
    ) -> WorkspaceResult<FileVersion> {
        let length = u64::try_from(content.len()).unwrap_or(u64::MAX);
        ensure_size(length, max_bytes)?;
        write_file(&opfs_root().await?, path, content, None).await
    }
}
async fn copy_entry(
    root: &FileSystemDirectoryHandle,
    source: &RelativePath,
    destination: &RelativePath,
) -> WorkspaceResult<()> {
    reject_root_operation(source)?;
    reject_root_operation(destination)?;
    if source == destination {
        return Err(WorkspaceError::invalid_path(
            "Source and destination must be different.",
        ));
    }
    if entry_exists(root, destination).await {
        return Err(WorkspaceError::new(
            ErrorCode::AlreadyExists,
            "The destination already exists.",
        ));
    }
    let source_kind = entry_kind(root, source).await?;
    if source_kind == EntryKind::File {
        return copy_file(root, source, destination).await;
    }
    if is_descendant(destination, source) {
        return Err(WorkspaceError::invalid_path(
            "A directory cannot be copied inside itself.",
        ));
    }
    create_directory_path(root, destination).await?;
    let mut pending = vec![(source.clone(), destination.clone())];
    while let Some((source_directory, destination_directory)) = pending.pop() {
        for handle in directory_handles(root, &source_directory).await? {
            let name = handle.name();
            let child_source = child_path(&source_directory, &name)?;
            let child_destination = child_path(&destination_directory, &name)?;
            match handle.kind() {
                FileSystemHandleKind::File => {
                    copy_file(root, &child_source, &child_destination).await?;
                }
                FileSystemHandleKind::Directory => {
                    create_directory_path(root, &child_destination).await?;
                    pending.push((child_source, child_destination));
                }
                _ => {
                    return Err(not_available("This browser file type is not supported."));
                }
            }
        }
    }
    Ok(())
}
async fn copy_file(
    root: &FileSystemDirectoryHandle,
    source: &RelativePath,
    destination: &RelativePath,
) -> WorkspaceResult<()> {
    let file = open_file(root, source).await?;
    let buffer = JsFuture::from(file.array_buffer())
        .await
        .map_err(|error| browser_error("Could not copy the file", error))?;
    write_file(root, destination, &Uint8Array::new(&buffer).to_vec(), None).await?;
    Ok(())
}
async fn create_directory_path(
    root: &FileSystemDirectoryHandle,
    path: &RelativePath,
) -> WorkspaceResult<()> {
    let (parent, name) = resolve_parent(root, path).await?;
    get_directory_handle(&parent, &name, true).await?;
    Ok(())
}
/// Moves with the browser's native `move()`, which is atomic, and falls back to
/// copy then delete where the browser or handle kind does not support it.
async fn move_entry(
    root: &FileSystemDirectoryHandle,
    source: &RelativePath,
    destination: &RelativePath,
) -> WorkspaceResult<()> {
    reject_root_operation(source)?;
    reject_root_operation(destination)?;
    if source == destination {
        return Err(WorkspaceError::invalid_path(
            "Source and destination must be different.",
        ));
    }
    if is_descendant(destination, source) {
        return Err(WorkspaceError::invalid_path(
            "A directory cannot be moved inside itself.",
        ));
    }
    let (source_parent, source_name) = resolve_parent(root, source).await?;
    let handle = entry_handle(&source_parent, &source_name).await?;
    let (destination_parent, destination_name) = resolve_parent(root, destination).await?;
    // A case-insensitive device folder finds `Readme` when asked for `README`.
    let mut case_only = false;
    if let Ok(existing) = entry_handle(&destination_parent, &destination_name).await {
        case_only = source.as_str().to_lowercase() == destination.as_str().to_lowercase()
            && JsFuture::from(handle.is_same_entry(&existing))
                .await
                .ok()
                .and_then(|same| same.as_bool())
                .unwrap_or(false);
        if !case_only {
            return Err(WorkspaceError::new(
                ErrorCode::AlreadyExists,
                "The destination already exists.",
            ));
        }
    }
    match handle
        .unchecked_ref::<MovableHandle>()
        .move_to(&destination_parent, &destination_name)
    {
        Ok(moving) => match JsFuture::from(moving).await {
            Ok(_) => return Ok(()),
            Err(error) if !move_unsupported(&error) => {
                return Err(browser_error("Could not move the entry", error));
            }
            Err(_) => {}
        },
        Err(error) if !move_unsupported(&error) => {
            return Err(browser_error("Could not move the entry", error));
        }
        Err(_) => {}
    }
    if case_only {
        return Err(not_available(
            "This browser cannot change only the letter case of a name. Rename it to a different name first.",
        ));
    }
    copy_entry(root, source, destination).await?;
    delete_entry(root, source).await
}
fn move_unsupported(error: &JsValue) -> bool {
    let name = Reflect::get(error, &JsValue::from_str("name"))
        .ok()
        .and_then(|name| name.as_string());
    matches!(name.as_deref(), Some("NotSupportedError" | "TypeError"))
}
async fn entry_handle(
    parent: &FileSystemDirectoryHandle,
    name: &str,
) -> WorkspaceResult<FileSystemHandle> {
    if let Ok(file) = get_file_handle(parent, name, false).await {
        return Ok(file.unchecked_into());
    }
    Ok(get_directory_handle(parent, name, false)
        .await?
        .unchecked_into())
}
/// Deletes with one recursive browser call rather than entry by entry, which
/// took minutes for a large directory such as `node_modules`.
async fn delete_entry(
    root: &FileSystemDirectoryHandle,
    path: &RelativePath,
) -> WorkspaceResult<()> {
    reject_root_operation(path)?;
    let (parent, name) = resolve_parent(root, path).await?;
    let options = FileSystemRemoveOptions::new();
    options.set_recursive(true);
    JsFuture::from(parent.remove_entry_with_options(&name, &options))
        .await
        .map_err(|error| browser_error("Could not delete the entry", error))?;
    Ok(())
}
async fn entry_kind(
    root: &FileSystemDirectoryHandle,
    path: &RelativePath,
) -> WorkspaceResult<EntryKind> {
    let (parent, name) = resolve_parent(root, path).await?;
    if get_file_handle(&parent, &name, false).await.is_ok() {
        Ok(EntryKind::File)
    } else {
        get_directory_handle(&parent, &name, false).await?;
        Ok(EntryKind::Directory)
    }
}
async fn entry_exists(root: &FileSystemDirectoryHandle, path: &RelativePath) -> bool {
    let Ok((parent, name)) = resolve_parent(root, path).await else {
        return false;
    };
    get_file_handle(&parent, &name, false).await.is_ok()
        || get_directory_handle(&parent, &name, false).await.is_ok()
}
async fn directory_handles(
    root: &FileSystemDirectoryHandle,
    path: &RelativePath,
) -> WorkspaceResult<Vec<FileSystemHandle>> {
    let directory = resolve_directory(root, path).await?;
    let iterator = directory.values();
    let mut handles = Vec::new();
    loop {
        let next = iterator
            .next()
            .map_err(|error| browser_error("Could not enumerate the directory", error))?;
        let result = JsFuture::from(next)
            .await
            .map_err(|error| browser_error("Could not enumerate the directory", error))?;
        if Reflect::get(&result, &JsValue::from_str("done"))
            .ok()
            .and_then(|value| value.as_bool())
            .unwrap_or(false)
        {
            break;
        }
        handles.push(
            Reflect::get(&result, &JsValue::from_str("value"))
                .map_err(|error| browser_error("Could not read a directory entry", error))?
                .unchecked_into(),
        );
    }
    Ok(handles)
}
fn reject_root_operation(path: &RelativePath) -> WorkspaceResult<()> {
    if path.is_root() {
        Err(WorkspaceError::new(
            ErrorCode::RootOperationRejected,
            "The workspace root cannot be modified.",
        ))
    } else {
        Ok(())
    }
}
fn is_descendant(candidate: &RelativePath, parent: &RelativePath) -> bool {
    candidate
        .as_str()
        .strip_prefix(parent.as_str())
        .is_some_and(|suffix| suffix.starts_with('/'))
}
fn permission_descriptor() -> WorkspaceResult<JsValue> {
    let descriptor = js_sys::Object::new();
    Reflect::set(
        &descriptor,
        &JsValue::from_str("mode"),
        &JsValue::from_str("readwrite"),
    )
    .map_err(|_| WorkspaceError::internal())?;
    Ok(descriptor.into())
}
async fn opfs_root() -> WorkspaceResult<FileSystemDirectoryHandle> {
    if let Some(directory) = LOCAL_ROOT.with(|root| root.borrow().clone()) {
        return Ok(directory);
    }
    private_storage_root().await
}

pub(crate) async fn private_storage_root() -> WorkspaceResult<FileSystemDirectoryHandle> {
    let window = web_sys::window().ok_or_else(|| not_available("A browser window is required."))?;
    let value = JsFuture::from(window.navigator().storage().get_directory())
        .await
        .map_err(|error| browser_error("Browser storage is unavailable", error))?;
    Ok(value.unchecked_into())
}
async fn resolve_directory(
    root: &FileSystemDirectoryHandle,
    path: &RelativePath,
) -> WorkspaceResult<FileSystemDirectoryHandle> {
    let mut directory = root.clone();
    for segment in segments(path) {
        directory = get_directory_handle(&directory, segment, false).await?;
    }
    Ok(directory)
}
async fn resolve_parent(
    root: &FileSystemDirectoryHandle,
    path: &RelativePath,
) -> WorkspaceResult<(FileSystemDirectoryHandle, String)> {
    if path.is_root() {
        return Err(WorkspaceError::new(
            ErrorCode::RootOperationRejected,
            "The workspace root cannot be modified.",
        ));
    }
    let mut parts = segments(path).collect::<Vec<_>>();
    let name = parts
        .pop()
        .ok_or_else(|| WorkspaceError::invalid_path("A file name is required."))?
        .to_owned();
    let mut directory = root.clone();
    for segment in parts {
        directory = get_directory_handle(&directory, segment, false).await?;
    }
    Ok((directory, name))
}
async fn open_file(root: &FileSystemDirectoryHandle, path: &RelativePath) -> WorkspaceResult<File> {
    let (parent, name) = resolve_parent(root, path).await?;
    file_from_directory(&parent, &name).await
}

async fn file_from_directory(
    parent: &FileSystemDirectoryHandle,
    name: &str,
) -> WorkspaceResult<File> {
    let handle = get_file_handle(parent, name, false).await?;
    file_from_handle(&handle).await
}

async fn file_from_handle(handle: &FileSystemFileHandle) -> WorkspaceResult<File> {
    let value = JsFuture::from(handle.get_file())
        .await
        .map_err(|error| browser_error("Could not open the file", error))?;
    Ok(value.unchecked_into())
}

/// Reads a bounded file from a specific project handle without switching the active workspace.
///
/// # Errors
/// Returns an error if the file cannot be read or exceeds the byte budget.
pub async fn read_project_file(
    root: &FileSystemDirectoryHandle,
    path: &RelativePath,
    max_bytes: u64,
) -> WorkspaceResult<BinaryFile> {
    let (parent, name) = resolve_parent(root, path).await?;
    read_binary_file(file_from_directory(&parent, &name).await?, max_bytes).await
}

async fn read_binary_file(file: File, max_bytes: u64) -> WorkspaceResult<BinaryFile> {
    let version = file_version(&file)?;
    ensure_size(version.length, max_bytes)?;
    let buffer = JsFuture::from(file.array_buffer())
        .await
        .map_err(|error| browser_error("Could not read the file", error))?;
    Ok(BinaryFile {
        content: Uint8Array::new(&buffer).to_vec(),
        version,
    })
}
async fn get_file_handle(
    directory: &FileSystemDirectoryHandle,
    name: &str,
    create: bool,
) -> WorkspaceResult<FileSystemFileHandle> {
    let options = FileSystemGetFileOptions::new();
    options.set_create(create);
    let value = JsFuture::from(directory.get_file_handle_with_options(name, &options))
        .await
        .map_err(|error| browser_error("Could not open the file entry", error))?;
    Ok(value.unchecked_into())
}
pub(crate) async fn get_directory_handle(
    directory: &FileSystemDirectoryHandle,
    name: &str,
    create: bool,
) -> WorkspaceResult<FileSystemDirectoryHandle> {
    let options = FileSystemGetDirectoryOptions::new();
    options.set_create(create);
    let value = JsFuture::from(directory.get_directory_handle_with_options(name, &options))
        .await
        .map_err(|error| browser_error("Could not open the directory entry", error))?;
    Ok(value.unchecked_into())
}
async fn entry_from_handle(
    parent: &RelativePath,
    handle: FileSystemHandle,
) -> WorkspaceResult<FileEntry> {
    let name = handle.name();
    let path = child_path(parent, &name)?;
    match handle.kind() {
        FileSystemHandleKind::File => {
            entry_from_file_handle(path, name, handle.unchecked_into()).await
        }
        FileSystemHandleKind::Directory => Ok(FileEntry {
            path,
            name,
            kind: EntryKind::Directory,
            size: 0,
            version: None,
        }),
        _ => Err(not_available("This browser file type is not supported.")),
    }
}
async fn entry_from_file_handle(
    path: RelativePath,
    name: String,
    handle: FileSystemFileHandle,
) -> WorkspaceResult<FileEntry> {
    let value = JsFuture::from(handle.get_file())
        .await
        .map_err(|error| browser_error("Could not inspect the file", error))?;
    let file = value.unchecked_into::<File>();
    let version = file_version(&file)?;
    Ok(FileEntry {
        path,
        name,
        kind: EntryKind::File,
        size: version.length,
        version: Some(version),
    })
}
async fn write_file(
    root: &FileSystemDirectoryHandle,
    path: &RelativePath,
    content: &[u8],
    expected: Option<&FileVersion>,
) -> WorkspaceResult<FileVersion> {
    let (parent, name) = resolve_parent(root, path).await?;
    if let Some(expected) = expected {
        let current = file_version(&file_from_directory(&parent, &name).await?)?;
        if &current != expected {
            return Err(WorkspaceError::new(
                ErrorCode::Conflict,
                "The file changed since it was opened.",
            ));
        }
    }
    let handle = get_file_handle(&parent, &name, expected.is_none()).await?;
    write_file_to_handle(&handle, content, None).await?;
    file_version(&file_from_handle(&handle).await?)
}

pub(crate) async fn write_project_entry(
    root: &FileSystemDirectoryHandle,
    path: &RelativePath,
    content: Option<&[u8]>,
) -> WorkspaceResult<()> {
    let mut directory = root.clone();
    let mut parts = segments(path).peekable();
    while let Some(name) = parts.next() {
        if let (None, Some(content)) = (parts.peek(), content) {
            let handle = get_file_handle(&directory, name, true).await?;
            return write_file_to_handle(&handle, content, None).await;
        }
        directory = get_directory_handle(&directory, name, true).await?;
    }
    Ok(())
}

async fn write_file_to_handle(
    handle: &FileSystemFileHandle,
    content: &[u8],
    baseline: Option<&TextFile>,
) -> WorkspaceResult<()> {
    let opening = handle
        .unchecked_ref::<WritableFileHandle>()
        .create_writable()
        .map_err(|_| {
            not_available(
                "This browser cannot save files. Use Safari 26 or later, or a current Chrome, Edge or Firefox.",
            )
        })?;
    let value = JsFuture::from(opening)
        .await
        .map_err(|error| browser_error("Could not open the file for writing", error))?;
    let writable = value.unchecked_into::<FileSystemWritableFileStream>();
    // `Uint8Array::from` copies into an exact-length buffer. Safari writes the
    // whole buffer behind a typed array, so never pass a view into WASM memory.
    let bytes = Uint8Array::from(content);
    let written = async {
        let write = writable
            .write_with_js_u8_array(&bytes)
            .map_err(|error| browser_error("Could not write the file", error))?;
        JsFuture::from(write)
            .await
            .map_err(|error| browser_error("Could not write the file", error))?;
        // The stream writes to a swap file until close. Millisecond timestamps
        // alone cannot distinguish rapid edits of the same byte length.
        if let Some(baseline) = baseline {
            let current = file_from_handle(handle).await?;
            if file_version(&current)? != baseline.version
                || read_binary_file(current, baseline.version.length)
                    .await?
                    .content
                    != baseline.content.as_bytes()
            {
                return Err(WorkspaceError::new(
                    ErrorCode::Conflict,
                    "The file changed since it was opened. Your edits are still in the editor.",
                ));
            }
        }
        JsFuture::from(writable.unchecked_ref::<WritableStream>().close())
            .await
            .map_err(|error| browser_error("Could not finish writing the file", error))
    }
    .await;
    if let Err(error) = written {
        // Discard the browser's swap file and leave the original contents intact.
        let _ = JsFuture::from(writable.unchecked_ref::<WritableStream>().abort()).await;
        return Err(error);
    }
    Ok(())
}
fn file_version(file: &File) -> WorkspaceResult<FileVersion> {
    let blob = file.unchecked_ref::<Blob>();
    let length = f64_to_u64(blob.size())?;
    let modified_millis = f64_to_u128(file.last_modified())?;
    Ok(FileVersion {
        length,
        modified_unix_nanos: modified_millis.saturating_mul(1_000_000),
    })
}
#[allow(
    clippy::as_conversions,
    clippy::cast_precision_loss,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "browser file metadata is exposed as finite non-negative JavaScript numbers"
)]
fn f64_to_u64(value: f64) -> WorkspaceResult<u64> {
    if !value.is_finite() || value.is_sign_negative() || value > u64::MAX as f64 {
        return Err(WorkspaceError::internal());
    }
    Ok(value as u64)
}
#[allow(
    clippy::as_conversions,
    clippy::cast_precision_loss,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "browser timestamps are exposed as finite non-negative JavaScript numbers"
)]
fn f64_to_u128(value: f64) -> WorkspaceResult<u128> {
    if !value.is_finite() || value.is_sign_negative() || value > u128::MAX as f64 {
        return Err(WorkspaceError::internal());
    }
    Ok(value as u128)
}
fn segments(path: &RelativePath) -> impl Iterator<Item = &str> {
    path.as_str()
        .split('/')
        .filter(|segment| !segment.is_empty())
}
fn child_path(parent: &RelativePath, name: &str) -> WorkspaceResult<RelativePath> {
    let value = if parent.is_root() {
        name.to_owned()
    } else {
        format!("{}/{}", parent.as_str(), name)
    };
    RelativePath::try_from(value)
}
fn entry_rank(kind: EntryKind) -> u8 {
    match kind {
        EntryKind::Directory => 0,
        EntryKind::File => 1,
        EntryKind::Symlink => 2,
    }
}
fn ensure_size(length: u64, maximum: u64) -> WorkspaceResult<()> {
    if length > maximum {
        return Err(WorkspaceError::new(
            ErrorCode::TooLarge,
            format!("The file is larger than the {maximum}-byte browser limit."),
        ));
    }
    Ok(())
}
#[allow(
    clippy::needless_pass_by_value,
    reason = "Promise rejection handlers receive an owned JavaScript handle"
)]
pub(crate) fn browser_error(context: &str, value: JsValue) -> WorkspaceError {
    let name = Reflect::get(&value, &JsValue::from_str("name"))
        .ok()
        .and_then(|name| name.as_string())
        .unwrap_or_default();
    let detail = value
        .as_string()
        .or_else(|| {
            let message = Reflect::get(&value, &JsValue::from_str("message")).ok()?;
            message.as_string()
        })
        .unwrap_or_else(|| "Unknown browser error".into());
    WorkspaceError::new(
        crate::error_codes::browser_error_code(&name),
        format!("{context}: {detail}"),
    )
}
fn not_available(message: &str) -> WorkspaceError {
    WorkspaceError::new(ErrorCode::Unavailable, message)
}
