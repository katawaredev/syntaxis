use std::{cell::RefCell, rc::Rc};

use js_sys::{Array, Date, Function, Promise, Reflect};
use syntaxis_workspace::{ErrorCode, RelativePath, WorkspaceError, WorkspaceResult};
use wasm_bindgen::{JsCast, JsValue, closure::Closure, prelude::wasm_bindgen};
use wasm_bindgen_futures::{JsFuture, future_to_promise};
use web_sys::{FileSystemDirectoryHandle, FileSystemHandle, FileSystemRemoveOptions, Navigator};

use crate::{
    opfs::{
        browser_error, directory_permission, get_directory_handle,
        local_directory_removal_supported, pick_directory, private_storage_root,
        remove_local_directory, remove_private_directory, set_active_root, write_project_entry,
    },
    storage::{
        add_project, clear_saved_directory, delete_project_record, load_directory, read_project,
        read_projects,
    },
};

pub const BROWSER_PROJECT_PREFIX: &str = "browser-project-";
const PRIVATE_PROJECTS: &str = ".syntaxis-projects";

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(extends = Navigator)]
    type ProjectNavigator;
    #[wasm_bindgen(method, getter, js_name = locks)]
    fn locks(this: &ProjectNavigator) -> WebLocks;
    type WebLocks;
    #[wasm_bindgen(method, catch, js_name = request)]
    fn lock(this: &WebLocks, name: &str, callback: &Function) -> Result<Promise, JsValue>;
}

pub struct BrowserProject {
    pub slug: String,
    pub name: String,
    pub root: String,
    pub created_ms: i64,
    directory: FileSystemDirectoryHandle,
    local: bool,
}

pub struct ProjectEntry {
    pub path: RelativePath,
    /// Directories have no file contents.
    pub content: Option<Vec<u8>>,
}

impl BrowserProject {
    #[must_use]
    pub const fn directory(&self) -> &FileSystemDirectoryHandle {
        &self.directory
    }

    #[must_use]
    pub const fn is_local(&self) -> bool {
        self.local
    }

    /// Requests write access to a selected device folder before deletion.
    ///
    /// # Errors
    /// Returns an error if deletion is unsupported or the browser withholds write access.
    pub async fn request_deletion_access(&self) -> WorkspaceResult<()> {
        if self.local {
            if !local_directory_removal_supported() {
                return Err(WorkspaceError::new(
                    ErrorCode::Unavailable,
                    "This browser cannot delete the selected folder.",
                ));
            }
            if !directory_permission(&self.directory, true).await? {
                return Err(WorkspaceError::new(
                    ErrorCode::PermissionDenied,
                    format!("Allow write access to {} to delete the folder.", self.root),
                ));
            }
        }
        Ok(())
    }

    /// Deletes this project's directory using its saved handle.
    ///
    /// # Errors
    /// Returns an error if the browser cannot delete the project directory.
    pub async fn delete_files(&self) -> WorkspaceResult<()> {
        if self.local {
            remove_local_directory(&self.directory).await
        } else {
            remove_private_directory(PRIVATE_PROJECTS, &self.name, &self.directory).await
        }
    }

    /// Restores a catalog record. `private_projects` caches the OPFS projects
    /// directory across records so listing does not reopen it for every entry.
    async fn from_record(
        record: JsValue,
        private_projects: &mut Option<FileSystemDirectoryHandle>,
    ) -> WorkspaceResult<Self> {
        let record = record
            .dyn_into::<Array>()
            .map_err(|_| WorkspaceError::internal())?;
        let string = |index| {
            record
                .get(index)
                .as_string()
                .ok_or_else(WorkspaceError::internal)
        };
        let slug = string(0)?;
        let name = string(1)?;
        let root = string(2)?;
        let created_ms = string(3)?.parse().map_err(|_| WorkspaceError::internal())?;
        let local = record
            .get(4)
            .as_bool()
            .ok_or_else(WorkspaceError::internal)?;
        let saved_directory = record.get(5);
        let directory = if !saved_directory.is_undefined() && !saved_directory.is_null() {
            saved_directory.unchecked_into()
        } else if local {
            return Err(WorkspaceError::new(
                ErrorCode::Unavailable,
                "Reconnect this device folder to open the project.",
            ));
        } else {
            // OPFS directories are stable by path, so keep only project metadata
            // in IndexedDB and reacquire the handle. Safari cannot clone these
            // handles into IndexedDB on some supported versions.
            let projects = if let Some(projects) = private_projects {
                projects.clone()
            } else {
                let root = private_storage_root().await?;
                let projects = get_directory_handle(&root, PRIVATE_PROJECTS, false).await?;
                private_projects.insert(projects).clone()
            };
            get_directory_handle(&projects, &name, false).await?
        };
        Ok(Self {
            slug,
            name,
            root,
            created_ms,
            directory,
            local,
        })
    }

    fn record(&self) -> Array {
        let record = Array::new();
        record.push(&JsValue::from_str(&self.slug));
        record.push(&JsValue::from_str(&self.name));
        record.push(&JsValue::from_str(&self.root));
        record.push(&JsValue::from_str(&self.created_ms.to_string()));
        record.push(&JsValue::from_bool(self.local));
        // User-selected device folders need their handle restored after reload.
        // Private OPFS project handles are reacquired by name in `from_record`.
        if self.local {
            record.push(self.directory.as_ref());
        }
        record
    }
}

/// Selects a writable parent without changing the active workspace.
///
/// # Errors
/// Returns an error if the browser declines the folder selection.
pub async fn pick_local_project_parent() -> WorkspaceResult<Option<FileSystemDirectoryHandle>> {
    pick_directory(true).await
}

/// Remembers a completed local clone by its child handle.
///
/// # Errors
/// Returns an error if the browser cannot assign or save a project record.
pub async fn register_local_child(
    parent_name: &str,
    directory: FileSystemDirectoryHandle,
) -> WorkspaceResult<BrowserProject> {
    remember_local_directory(directory, Some(parent_name.to_owned())).await
}

/// Registers a picked directory and makes it the active workspace.
///
/// # Errors
/// Returns errors when the directory picker or project registry is unavailable.
pub async fn open_local_project() -> WorkspaceResult<Option<BrowserProject>> {
    let Some(directory) = pick_directory(true).await? else {
        return Ok(None);
    };
    let project = remember_local_directory(directory, None).await?;
    set_active_root(Some(project.directory.clone()));
    Ok(Some(project))
}

async fn remember_local_directory(
    directory: FileSystemDirectoryHandle,
    parent_name: Option<String>,
) -> WorkspaceResult<BrowserProject> {
    with_project_lock(async move {
        let handle = directory.unchecked_ref::<FileSystemHandle>();
        let name = handle.name();
        for project in read_registered_projects().await? {
            if project.local && project.name == name {
                let saved = project.directory.unchecked_ref::<FileSystemHandle>();
                if JsFuture::from(handle.is_same_entry(saved))
                    .await
                    .is_ok_and(|value| value.as_bool() == Some(true))
                {
                    return Ok(project);
                }
            }
        }
        register_local_directory(directory, name, parent_name).await
    })
    .await
}

async fn register_local_directory(
    directory: FileSystemDirectoryHandle,
    name: String,
    parent_name: Option<String>,
) -> WorkspaceResult<BrowserProject> {
    let root = parent_name.map_or_else(|| name.clone(), |parent| format!("{parent}/{name}"));
    let project = BrowserProject {
        slug: project_slug()?,
        root,
        name,
        created_ms: created_at()?,
        directory,
        local: true,
    };
    add_project(&project.slug, &project.record()).await?;
    Ok(project)
}

fn project_slug() -> WorkspaceResult<String> {
    let crypto = web_sys::window()
        .ok_or_else(WorkspaceError::internal)?
        .crypto()
        .map_err(|error| browser_error("Could not assign a project ID", error))?;
    Ok(format!("{BROWSER_PROJECT_PREFIX}{}", crypto.random_uuid()))
}

fn created_at() -> WorkspaceResult<i64> {
    // Date.now returns whole milliseconds, within the JS date range.
    Date::now()
        .to_string()
        .parse()
        .map_err(|_| WorkspaceError::internal())
}

/// Creates and remembers a new project in a previously selected folder or in private storage.
///
/// # Errors
/// Returns errors for denied access, existing entries, or failed storage.
pub async fn create_project(
    name: &str,
    local_parent: Option<&FileSystemDirectoryHandle>,
) -> WorkspaceResult<BrowserProject> {
    create_initialized_project(name, local_parent, Vec::new()).await
}

/// Creates a private project and registers it after its initial files are written.
///
/// # Errors
/// Returns an error if project creation or writing any entry fails.
pub async fn create_project_with_entries(
    name: &str,
    entries: Vec<ProjectEntry>,
) -> WorkspaceResult<BrowserProject> {
    create_initialized_project(name, None, entries).await
}

async fn create_initialized_project(
    name: &str,
    local_parent: Option<&FileSystemDirectoryHandle>,
    entries: Vec<ProjectEntry>,
) -> WorkspaceResult<BrowserProject> {
    let name = name.trim();
    if name.is_empty()
        || name.len() > 255
        || name.contains(['/', '\\'])
        || matches!(name, "." | "..")
        || name.chars().any(char::is_control)
    {
        return Err(WorkspaceError::invalid_path(
            "Enter a single project folder name.",
        ));
    }
    let local = local_parent.is_some();
    let parent = if let Some(parent) = local_parent {
        parent.clone()
    } else {
        let root = private_storage_root().await?;
        get_directory_handle(&root, PRIVATE_PROJECTS, true).await?
    };
    let slug = project_slug()?;
    let root = if local {
        format!(
            "{}/{name}",
            parent.unchecked_ref::<FileSystemHandle>().name()
        )
    } else {
        format!("opfs://syntaxis-browser/{PRIVATE_PROJECTS}/{name}")
    };
    let name = name.to_owned();
    let project =
        with_project_lock(
            async move { create_child(&parent, slug, name, root, local, entries).await },
        )
        .await?;
    if !local {
        request_persistent_storage();
    }
    set_active_root(Some(project.directory.clone()));
    Ok(project)
}

/// Asks the browser not to evict private projects under storage pressure.
/// The browser decides, silently or with a prompt; the result is advisory.
fn request_persistent_storage() {
    if let Some(window) = web_sys::window() {
        let _ = window.navigator().storage().persist();
    }
}

async fn with_project_lock<T: 'static>(
    operation: impl Future<Output = WorkspaceResult<T>> + 'static,
) -> WorkspaceResult<T> {
    let result = Rc::new(RefCell::new(None));
    let output = Rc::clone(&result);
    let callback = Closure::once_into_js(move || {
        future_to_promise(async move {
            *output.borrow_mut() = Some(operation.await);
            Ok(JsValue::UNDEFINED)
        })
    });
    let context = "Could not acquire the browser project lock";
    let navigator = web_sys::window()
        .ok_or_else(WorkspaceError::internal)?
        .navigator();
    let locked = navigator
        .unchecked_ref::<ProjectNavigator>()
        .locks()
        .lock("syntaxis:new-project", callback.unchecked_ref())
        .map_err(|error| browser_error(context, error))?;
    JsFuture::from(locked)
        .await
        .map_err(|error| browser_error(context, error))?;
    result.take().ok_or_else(WorkspaceError::internal)?
}

async fn create_child(
    parent: &FileSystemDirectoryHandle,
    slug: String,
    name: String,
    root: String,
    local: bool,
    entries: Vec<ProjectEntry>,
) -> WorkspaceResult<BrowserProject> {
    let exists = || {
        WorkspaceError::new(
            ErrorCode::AlreadyExists,
            format!("An entry named \"{name}\" already exists. Choose another name."),
        )
    };
    match get_directory_handle(parent, &name, false).await {
        Ok(_)
        | Err(WorkspaceError {
            code: ErrorCode::InvalidPath,
            ..
        }) => return Err(exists()),
        Err(WorkspaceError {
            code: ErrorCode::NotFound,
            ..
        }) => {}
        Err(error) => return Err(error),
    }
    let directory = get_directory_handle(parent, &name, true).await?;
    if !directory_is_empty(&directory).await? {
        return Err(exists());
    }
    let project = BrowserProject {
        slug,
        name,
        root,
        created_ms: created_at()?,
        directory,
        local,
    };
    let populated = !entries.is_empty();
    let initialized = async {
        for entry in entries {
            write_project_entry(&project.directory, &entry.path, entry.content.as_deref()).await?;
        }
        add_project(&project.slug, &project.record()).await
    }
    .await;
    if let Err(error) = initialized {
        if !local {
            let options = FileSystemRemoveOptions::new();
            options.set_recursive(populated);
            let _ = JsFuture::from(parent.remove_entry_with_options(&project.name, &options)).await;
            return Err(error);
        }
        return Err(WorkspaceError::new(
            error.code,
            format!(
                "{}. The empty folder was created at {} and can be opened manually.",
                error.message, project.root,
            ),
        ));
    }
    Ok(project)
}

/// Returns the browser's registered projects, including folders that may need permission.
///
/// # Errors
/// Returns an error if project storage cannot be read.
pub async fn list_projects() -> WorkspaceResult<Vec<BrowserProject>> {
    // Older builds kept only the last picker result in a separate slot.
    if let Ok(Some(directory)) = load_directory().await
        && remember_local_directory(directory, None).await.is_ok()
    {
        let _ = clear_saved_directory().await;
    }
    read_registered_projects().await
}

async fn read_registered_projects() -> WorkspaceResult<Vec<BrowserProject>> {
    let records = read_projects().await?;
    let mut private_projects = None;
    let mut projects = Vec::new();
    for record in records.iter() {
        let fields = Array::from(&record);
        let private_slug = (fields.get(4).as_bool() == Some(false))
            .then(|| fields.get(0).as_string())
            .flatten();
        match BrowserProject::from_record(record, &mut private_projects).await {
            Ok(project) => projects.push(project),
            // A private project's OPFS folder cannot be reconnected once it is
            // gone, for example after a deletion interrupted before its record
            // was forgotten. Forget the record so it neither hides every other
            // project nor resolves to a later project created with the same name.
            Err(error) if error.code == ErrorCode::NotFound => {
                if let Some(slug) = private_slug {
                    let _ = delete_project_record(&slug).await;
                }
            }
            Err(error) => return Err(error),
        }
    }
    Ok(projects)
}

/// Reads the saved entry without changing the active workspace.
///
/// # Errors
/// Returns an error if the project is missing or its record cannot be read.
pub async fn registered_project(slug: &str) -> WorkspaceResult<BrowserProject> {
    let record = read_project(slug).await?;
    if record.is_undefined() {
        return Err(WorkspaceError::new(
            ErrorCode::NotFound,
            "This browser project is unavailable.",
        ));
    }
    BrowserProject::from_record(record, &mut None).await
}

/// Opens a registered project by its saved child handle.
///
/// # Errors
/// Returns an error if the project is missing or the browser has withheld access.
pub async fn open_project(slug: &str, request_access: bool) -> WorkspaceResult<BrowserProject> {
    let project = registered_project(slug).await?;
    if project.local && !directory_permission(&project.directory, request_access).await? {
        return Err(WorkspaceError::new(
            ErrorCode::PermissionDenied,
            format!("Allow access to {} to reopen the project.", project.root),
        ));
    }
    // Check that the underlying folder still exists before changing the active root.
    directory_is_empty(&project.directory).await?;
    set_active_root(Some(project.directory.clone()));
    Ok(project)
}

/// Removes the saved project entry after deletion.
///
/// # Errors
/// Returns an error if the browser cannot update the project registry.
pub async fn forget_project(slug: &str) -> WorkspaceResult<()> {
    delete_project_record(slug).await
}

async fn directory_is_empty(directory: &FileSystemDirectoryHandle) -> WorkspaceResult<bool> {
    let context = "Could not access the project folder";
    let next = directory
        .keys()
        .next()
        .map_err(|error| browser_error(context, error))?;
    let first = JsFuture::from(next)
        .await
        .map_err(|error| browser_error(context, error))?;
    let done = Reflect::get(&first, &JsValue::from_str("done"))
        .map_err(|error| browser_error(context, error))?;
    done.as_bool().ok_or_else(WorkspaceError::internal)
}
