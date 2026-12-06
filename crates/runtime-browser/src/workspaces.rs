use std::rc::Rc;

use crate::git::{git_request, start_local_clone};
use async_trait::async_trait;
use serde::Deserialize;
use serde_json::json;
use syntaxis_app_contracts::AppError;
use syntaxis_app_contracts::{AppErrorCode, ErrorSource, RetryAdvice};
use syntaxis_app_shell::{
    ProjectStarter, ProjectTemplate, RuntimeStatusPort, WorkspaceCatalogPort, WorkspaceCloneEvent,
    WorkspaceClonePort, WorkspaceCloneStream, WorkspaceLocalParent, WorkspaceProjectForm,
    WorkspaceProjectPort,
};
use syntaxis_git::{ClonePhase, CloneProgress, CloneRequest};
use syntaxis_workspace::{
    ExecutionLocation, RuntimeCapabilities, RuntimeCapability, RuntimeIdentity, RuntimeState,
    WorkspaceAvailability, WorkspaceIcon, WorkspaceIconSymbol, WorkspaceId, WorkspaceProfile,
    WorkspaceRecord, WorkspaceSection,
};
use syntaxis_workspace_browser::{
    BROWSER_PROJECT_PREFIX, BrowserProject, create_project, delete_private_git_project,
    forget_project, list_private_git_projects, list_projects, local_directory_picker_supported,
    local_directory_removal_supported, open_project, pick_local_project_parent,
    private_git_project_directory, registered_project,
};
use web_sys::FileSystemDirectoryHandle;

#[derive(Clone, Copy, Debug, Default)]
pub struct BrowserWorkspaceCatalog;

#[async_trait(?Send)]
impl WorkspaceCatalogPort for BrowserWorkspaceCatalog {
    async fn list(&self) -> Result<Vec<WorkspaceRecord>, AppError> {
        let mut records = browser_project_records().await?;
        if let Some(storage) = recent_storage() {
            records.retain_mut(|workspace| {
                let Ok(Some(value)) = storage.get_item(&recent_key(workspace)) else {
                    return true;
                };
                if value == "hidden" {
                    return false;
                }
                if let Ok(opened) = value.parse() {
                    workspace.last_opened_unix_ms = opened;
                }
                true
            });
        }
        records.sort_by_key(|workspace| std::cmp::Reverse(workspace.last_opened_unix_ms));
        Ok(records)
    }

    async fn list_removed_from_recents(&self) -> Result<Vec<WorkspaceRecord>, AppError> {
        let Some(storage) = recent_storage() else {
            return Ok(Vec::new());
        };
        let mut records = browser_project_records().await?;
        records.retain(|workspace| {
            storage
                .get_item(&recent_key(workspace))
                .is_ok_and(|value| value.as_deref() == Some("hidden"))
        });
        records.sort_by(|left, right| left.name.cmp(&right.name).then(left.slug.cmp(&right.slug)));
        Ok(records)
    }

    async fn resolve(&self, slug: &str) -> Result<WorkspaceRecord, AppError> {
        if slug.starts_with(BROWSER_PROJECT_PREFIX) {
            return open_project(slug, false)
                .await
                .map(registered_workspace)
                .map_err(AppError::from);
        }
        if let Some(name) = slug.strip_prefix("git-") {
            syntaxis_workspace_browser::select_private_project(name)
                .await
                .map_err(AppError::from)?;
            return Ok(cloned_workspace(name));
        }
        if slug == "browser" {
            syntaxis_workspace_browser::set_private_workspace();
            return Ok(browser_workspace(slug));
        }
        Err(AppError::new(
            AppErrorCode::NotFound,
            "This workspace is unavailable. Open the folder again from Home.",
            RetryAdvice::AfterUserAction,
            ErrorSource::Workspace,
        ))
    }

    fn supports_removing_from_recents(&self) -> bool {
        recent_storage().is_some()
    }

    async fn remove_from_recents(&self, workspace: &WorkspaceRecord) -> Result<(), AppError> {
        save_recent(workspace, "hidden")
    }

    fn supports_deleting_project_files(&self, workspace: &WorkspaceRecord) -> bool {
        workspace.root.starts_with("opfs://syntaxis-browser/")
            || local_directory_removal_supported()
    }

    async fn delete_project_files(&self, workspace: &WorkspaceRecord) -> Result<(), AppError> {
        let clone_name = workspace.slug.strip_prefix("git-").map(str::to_owned);
        let (project, directory) = if let Some(name) = &clone_name {
            (None, private_git_project_directory(name).await?)
        } else {
            let project = registered_project(&workspace.slug).await?;
            project.request_deletion_access().await?;
            let directory = project.directory().clone();
            (Some(project), directory)
        };
        let root = directory.clone();
        let registered = project.is_some();
        let device_folder = project.as_ref().is_some_and(BrowserProject::is_local);
        crate::kernel::with_workspace_cleanup(&root, &workspace.id.0, device_folder, async move {
            if let Some(project) = project {
                project.delete_files().await?;
            } else if let Some(name) = clone_name {
                delete_private_git_project(&name, &directory).await?;
            }
            Ok(())
        })
        .await?;
        clear_saved_project_settings(workspace)?;
        if registered {
            forget_project(&workspace.slug).await?;
        }
        Ok(())
    }

    fn can_reconnect(&self, slug: &str) -> bool {
        slug.starts_with(BROWSER_PROJECT_PREFIX)
    }

    async fn reconnect(&self, slug: &str) -> Result<(), AppError> {
        open_project(slug, true)
            .await
            .map(|_| ())
            .map_err(AppError::from)
    }

    async fn touch(&self, workspace: &WorkspaceRecord) -> Result<(), AppError> {
        let opened = js_sys::Date::now().to_string();
        save_recent(workspace, &opened)?;
        let directory = if workspace.slug.starts_with(BROWSER_PROJECT_PREFIX) {
            registered_project(&workspace.slug)
                .await
                .map(|project| project.directory().clone())
        } else if let Some(name) = workspace.slug.strip_prefix("git-") {
            private_git_project_directory(name).await
        } else {
            return Ok(());
        };
        if let Ok(directory) = directory {
            let metadata = crate::project_metadata::detect(workspace.id.clone(), &directory).await;
            if let Some(storage) = recent_storage()
                && storage
                    .get_item(&recent_key(workspace))
                    .is_ok_and(|value| value.as_deref() == Some(opened.as_str()))
            {
                crate::project_metadata::store(&storage, metadata);
            }
        }
        Ok(())
    }

    async fn remember_section(
        &self,
        workspace: &WorkspaceRecord,
        section: WorkspaceSection,
    ) -> Result<(), AppError> {
        let value = serde_json::to_string(&section).map_err(|_| browser_preferences_error())?;
        save_project_setting(&section_key(workspace), &value)
    }
}

#[async_trait(?Send)]
impl WorkspaceProjectPort for BrowserWorkspaceCatalog {
    fn form(&self) -> WorkspaceProjectForm {
        let local_parent_picker =
            if web_sys::window().is_some_and(|window| !window.is_secure_context()) {
                Err("Open Syntaxis over HTTPS or on localhost to choose a folder.")
            } else if local_directory_picker_supported() {
                Ok(())
            } else {
                Err("Open Syntaxis directly in Chrome or Edge to choose a folder.")
            };
        WorkspaceProjectForm::Named {
            local_parent_picker,
        }
    }

    fn starter(&self, template: ProjectTemplate) -> Option<ProjectStarter> {
        Some(crate::project_starters::starter(template))
    }

    fn prepare_initializer(&self, command: &str, name: &str) -> String {
        crate::project_starters::prepare_initializer(command, name)
    }

    async fn create_project(&self, name: &str) -> Result<WorkspaceRecord, AppError> {
        create_project(name, None)
            .await
            .map(registered_workspace)
            .map_err(AppError::from)
    }

    fn archive_import_limit(&self) -> Option<u64> {
        Some(crate::transfer::MAX_ARCHIVE_WORKSPACE_BYTES)
    }

    async fn create_project_from_archive(
        &self,
        name: &str,
        bytes: Vec<u8>,
    ) -> Result<WorkspaceRecord, AppError> {
        crate::transfer::create_archive_project(name, bytes)
            .await
            .map(registered_workspace)
    }

    async fn choose_parent(&self) -> Result<Option<Rc<dyn WorkspaceLocalParent>>, AppError> {
        let directory = pick_local_project_parent().await.map_err(AppError::from)?;
        Ok(directory.map(|directory| {
            let name = directory.name();
            let parent: Rc<dyn WorkspaceLocalParent> =
                Rc::new(BrowserLocalParent { directory, name });
            parent
        }))
    }
}

struct BrowserLocalParent {
    directory: FileSystemDirectoryHandle,
    name: String,
}

#[async_trait(?Send)]
impl WorkspaceLocalParent for BrowserLocalParent {
    fn name(&self) -> &str {
        &self.name
    }

    async fn create_project(&self, name: &str) -> Result<WorkspaceRecord, AppError> {
        create_project(name, Some(&self.directory))
            .await
            .map(registered_workspace)
            .map_err(AppError::from)
    }

    async fn clone_repository(
        &self,
        request: CloneRequest,
    ) -> Result<Box<dyn WorkspaceCloneStream>, AppError> {
        let id = start_local_clone(&request, &self.directory).await?;
        Ok(Box::new(BrowserCloneStream {
            id,
            finished: false,
        }))
    }
}

pub(super) fn registered_workspace(project: BrowserProject) -> WorkspaceRecord {
    let mut workspace = browser_workspace(&project.slug);
    workspace.id = WorkspaceId::new(project.slug);
    workspace.name = project.name;
    workspace.root = project.root;
    workspace.registered_at_unix_ms = project.created_ms;
    workspace.last_opened_unix_ms = project.created_ms;
    workspace
}

fn recent_storage() -> Option<web_sys::Storage> {
    web_sys::window()?.local_storage().ok().flatten()
}

async fn browser_project_records() -> Result<Vec<WorkspaceRecord>, AppError> {
    let projects = list_projects().await?;
    let mut records: Vec<_> = projects.into_iter().map(registered_workspace).collect();
    match list_private_git_projects().await {
        Ok(names) => records.extend(names.iter().map(|name| cloned_workspace(name))),
        Err(error) if records.is_empty() => return Err(AppError::from(error)),
        Err(_) => {}
    }
    if let Some(storage) = recent_storage() {
        crate::project_metadata::apply(&storage, &mut records);
        for workspace in &mut records {
            workspace.last_section = storage
                .get_item(&section_key(workspace))
                .ok()
                .flatten()
                .and_then(|value| serde_json::from_str(&value).ok())
                .unwrap_or_default();
        }
    }
    Ok(records)
}

fn clear_saved_project_settings(workspace: &WorkspaceRecord) -> Result<(), AppError> {
    let Some(storage) = recent_storage() else {
        return Ok(());
    };
    let storage_error = |_| {
        AppError::new(
            AppErrorCode::Internal,
            "Could not clear the saved browser project settings.",
            RetryAdvice::AfterUserAction,
            ErrorSource::Workspace,
        )
    };
    storage
        .remove_item(&recent_key(workspace))
        .map_err(storage_error)?;
    storage
        .remove_item(&section_key(workspace))
        .map_err(storage_error)?;
    storage
        .remove_item(&crate::files::session_key(&workspace.id))
        .map_err(storage_error)?;
    storage
        .remove_item(&crate::preview::settings_key(workspace))
        .map_err(storage_error)?;
    crate::project_metadata::forget(&storage, &workspace.id);
    let draft_prefix = syntaxis_module_ai::draft_storage_prefix(&workspace.id.0);
    for index in (0..storage.length().map_err(storage_error)?).rev() {
        if let Some(key) = storage.key(index).map_err(storage_error)?
            && key.starts_with(&draft_prefix)
        {
            storage.remove_item(&key).map_err(storage_error)?;
        }
    }
    Ok(())
}

fn recent_key(workspace: &WorkspaceRecord) -> String {
    format!("syntaxis.browser.recent.{}", workspace.slug)
}

fn save_recent(workspace: &WorkspaceRecord, value: &str) -> Result<(), AppError> {
    save_project_setting(&recent_key(workspace), value)
}

fn section_key(workspace: &WorkspaceRecord) -> String {
    format!("syntaxis.browser.section.{}", workspace.slug)
}

fn save_project_setting(key: &str, value: &str) -> Result<(), AppError> {
    recent_storage()
        .and_then(|storage| storage.set_item(key, value).ok())
        .ok_or_else(browser_preferences_error)
}

fn browser_preferences_error() -> AppError {
    AppError::new(
        AppErrorCode::Internal,
        "Could not save browser project preferences.",
        RetryAdvice::AfterUserAction,
        ErrorSource::Workspace,
    )
}

fn cloned_workspace(name: &str) -> WorkspaceRecord {
    let mut workspace = browser_workspace(&format!("git-{name}"));
    workspace.id = WorkspaceId::new(format!("browser-git-{name}"));
    workspace.name = name.to_owned();
    workspace.root = format!("opfs://syntaxis-browser/.syntaxis-repositories/{name}");
    workspace
}

fn clone_error(message: impl Into<String>) -> AppError {
    AppError::new(
        AppErrorCode::InvalidInput,
        message,
        RetryAdvice::AfterUserAction,
        ErrorSource::Git,
    )
}

#[derive(Deserialize)]
struct CloneStatus {
    done: bool,
    cancelled: bool,
    error: Option<String>,
    name: String,
    slug: Option<String>,
    phase: ClonePhase,
    percent: Option<u8>,
}

struct BrowserCloneStream {
    id: String,
    finished: bool,
}

#[async_trait(?Send)]
impl WorkspaceClonePort for BrowserWorkspaceCatalog {
    fn destination_form(&self) -> WorkspaceProjectForm {
        WorkspaceProjectPort::form(self)
    }

    fn supports_blobless(&self) -> bool {
        false
    }

    fn destination_description(&self) -> &'static str {
        "Clone an HTTPS repository using a full or shallow clone."
    }

    async fn start(
        &self,
        request: CloneRequest,
    ) -> Result<Box<dyn WorkspaceCloneStream>, AppError> {
        let id = git_request("startClone", json!(request)).await?;
        Ok(Box::new(BrowserCloneStream {
            id,
            finished: false,
        }))
    }
}

#[async_trait(?Send)]
impl WorkspaceCloneStream for BrowserCloneStream {
    async fn receive(&mut self) -> Result<Option<WorkspaceCloneEvent>, AppError> {
        if self.finished {
            return Ok(None);
        }
        let status: CloneStatus = git_request("cloneStatus", json!(self.id)).await?;
        if !status.done {
            return Ok(Some(WorkspaceCloneEvent::Progress(CloneProgress {
                phase: status.phase,
                percent: status.percent,
            })));
        }
        let outcome = if status.cancelled {
            Ok(WorkspaceCloneEvent::Cancelled)
        } else if let Some(error) = status.error {
            Err(clone_error(error))
        } else {
            let workspace = if let Some(slug) = status.slug {
                open_project(&slug, false).await.map(registered_workspace)
            } else {
                syntaxis_workspace_browser::select_private_project(&status.name)
                    .await
                    .map(|()| cloned_workspace(&status.name))
            };
            workspace
                .map(|workspace| WorkspaceCloneEvent::Completed(Box::new(workspace)))
                .map_err(AppError::from)
        };
        self.finished = true;
        let id = self.id.clone();
        dioxus::dioxus_core::spawn_forever(async move {
            let _result = git_request::<bool>("finishClone", json!(id)).await;
        });
        outcome.map(Some)
    }

    async fn cancel(&self) -> Result<(), AppError> {
        git_request::<bool>("cancelClone", json!(self.id)).await?;
        Ok(())
    }
}

#[async_trait(?Send)]
impl RuntimeStatusPort for BrowserWorkspaceCatalog {
    async fn state(&self) -> Result<RuntimeState, AppError> {
        Ok(RuntimeState::Ready {
            identity: RuntimeIdentity {
                location: ExecutionLocation::Local,
                label: "Browser runtime".into(),
            },
            capabilities: RuntimeCapabilities {
                available: vec![
                    RuntimeCapability::Filesystem,
                    RuntimeCapability::Terminal,
                    RuntimeCapability::Git,
                    RuntimeCapability::Agent,
                    RuntimeCapability::LanguageServices,
                    RuntimeCapability::Preview,
                ],
            },
        })
    }
}

fn browser_workspace(slug: &str) -> WorkspaceRecord {
    WorkspaceRecord {
        id: WorkspaceId::new("browser-opfs"),
        slug: slug.to_owned(),
        name: if slug == "browser" {
            "Browser workspace".into()
        } else {
            slug.replace('-', " ")
        },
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
