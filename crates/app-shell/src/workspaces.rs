use std::rc::Rc;

use async_trait::async_trait;
use syntaxis_app_contracts::{AppError, ErrorSource};
use syntaxis_git::{CloneProgress, CloneRequest};
use syntaxis_workspace::{
    BrowseDirectory, BrowseRoot, EventBatch, RuntimeState, WorkspaceCleanupEntry, WorkspaceRecord,
    WorkspaceSection,
};

use crate::ProjectTemplate;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AuthAction {
    pub label: String,
    pub endpoint: String,
}

#[async_trait(?Send)]
pub trait RuntimeStatusPort: Send + Sync {
    async fn state(&self) -> Result<RuntimeState, AppError>;
}

#[async_trait(?Send)]
pub trait WorkspaceFolderPort: Send + Sync {
    async fn roots(&self) -> Result<Vec<BrowseRoot>, AppError>;
    async fn directories(&self, absolute_path: &str) -> Result<Vec<BrowseDirectory>, AppError>;
    async fn register(&self, absolute_path: &str) -> Result<WorkspaceRecord, AppError>;
}

#[async_trait(?Send)]
pub trait WorkspaceClonePort: Send + Sync {
    fn destination_form(&self) -> WorkspaceProjectForm {
        WorkspaceProjectForm::RuntimePath
    }
    fn supports_blobless(&self) -> bool {
        true
    }
    fn destination_description(&self) -> &'static str {
        "Clone a repository into an exposed runtime folder."
    }
    async fn start(&self, request: CloneRequest)
    -> Result<Box<dyn WorkspaceCloneStream>, AppError>;
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum WorkspaceCloneEvent {
    Started,
    Progress(CloneProgress),
    Completed(Box<WorkspaceRecord>),
    Cancelled,
}

#[async_trait(?Send)]
pub trait WorkspaceCloneStream {
    async fn receive(&mut self) -> Result<Option<WorkspaceCloneEvent>, AppError>;
    async fn cancel(&self) -> Result<(), AppError>;
}

#[async_trait(?Send)]
pub trait WorkspaceProjectPort: Send + Sync {
    fn form(&self) -> WorkspaceProjectForm {
        WorkspaceProjectForm::RuntimePath
    }
    fn starter(&self, _template: ProjectTemplate) -> Option<ProjectStarter> {
        None
    }
    fn prepare_initializer(&self, command: &str, _name: &str) -> String {
        command.to_owned()
    }
    async fn create_project(&self, path: &str) -> Result<WorkspaceRecord, AppError>;
    fn archive_import_limit(&self) -> Option<u64> {
        None
    }
    async fn create_project_from_archive(
        &self,
        _name: &str,
        _bytes: Vec<u8>,
    ) -> Result<WorkspaceRecord, AppError> {
        Err(AppError::unsupported(
            "Creating a project from an archive is unavailable.",
            ErrorSource::Workspace,
        ))
    }
    async fn choose_parent(&self) -> Result<Option<Rc<dyn WorkspaceLocalParent>>, AppError> {
        Err(AppError::unsupported(
            "Local project creation is unavailable.",
            ErrorSource::Workspace,
        ))
    }
}

#[async_trait(?Send)]
pub trait WorkspaceLocalParent {
    fn name(&self) -> &str;
    async fn create_project(&self, name: &str) -> Result<WorkspaceRecord, AppError>;
    async fn clone_repository(
        &self,
        request: CloneRequest,
    ) -> Result<Box<dyn WorkspaceCloneStream>, AppError>;
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum WorkspaceProjectForm {
    RuntimePath,
    Named {
        local_parent_picker: Result<(), &'static str>,
    },
}

#[derive(Clone, Copy, Debug)]
pub struct ProjectStarter {
    pub description: &'static str,
    pub command: Option<&'static str>,
}

/// Optional operations exposed by runtimes that manage registered workspaces
/// and their shared development tool cache.
#[async_trait(?Send)]
pub trait WorkspaceManagementPort: Send + Sync {
    async fn refresh(&self, workspace: &WorkspaceRecord) -> Result<WorkspaceRecord, AppError>;
    async fn load_notes(&self, workspace: &WorkspaceRecord) -> Result<String, AppError>;
    async fn save_notes(&self, workspace: &WorkspaceRecord, notes: &str) -> Result<(), AppError>;
    async fn cleanup_entries(
        &self,
        workspace: &WorkspaceRecord,
    ) -> Result<Vec<WorkspaceCleanupEntry>, AppError>;
    async fn cleanup(
        &self,
        workspace: &WorkspaceRecord,
        selected: Vec<String>,
    ) -> Result<usize, AppError>;
    async fn remove(&self, workspace: &WorkspaceRecord, delete_files: bool)
    -> Result<(), AppError>;
    async fn update_installed_tools(&self) -> Result<(), AppError>;
    async fn prune_installed_tools(&self) -> Result<(), AppError>;
    async fn clear_mise_tools(&self) -> Result<(), AppError>;
    async fn clear_runtime_caches(&self) -> Result<usize, AppError>;
    async fn clear_runtime_tools(&self) -> Result<usize, AppError>;
}

#[async_trait(?Send)]
pub trait WorkspaceCatalogPort: Send + Sync {
    async fn list(&self) -> Result<Vec<WorkspaceRecord>, AppError>;
    async fn list_removed_from_recents(&self) -> Result<Vec<WorkspaceRecord>, AppError> {
        Ok(Vec::new())
    }
    async fn resolve(&self, slug: &str) -> Result<WorkspaceRecord, AppError>;
    fn supports_removing_from_recents(&self) -> bool {
        false
    }
    async fn remove_from_recents(&self, _workspace: &WorkspaceRecord) -> Result<(), AppError> {
        Err(AppError::unsupported(
            "Removing a project from recents is unavailable.",
            ErrorSource::Workspace,
        ))
    }
    fn supports_deleting_project_files(&self, _workspace: &WorkspaceRecord) -> bool {
        false
    }
    async fn delete_project_files(&self, _workspace: &WorkspaceRecord) -> Result<(), AppError> {
        Err(AppError::unsupported(
            "Deleting project files is unavailable.",
            ErrorSource::Workspace,
        ))
    }
    fn can_reconnect(&self, _slug: &str) -> bool {
        false
    }
    async fn reconnect(&self, _slug: &str) -> Result<(), AppError> {
        Err(AppError::unsupported(
            "Workspace access cannot be renewed here.",
            ErrorSource::Workspace,
        ))
    }
    async fn touch(&self, workspace: &WorkspaceRecord) -> Result<(), AppError>;
    async fn remember_section(
        &self,
        workspace: &WorkspaceRecord,
        section: WorkspaceSection,
    ) -> Result<(), AppError>;
}

#[async_trait(?Send)]
pub trait WorkspaceEventStream {
    async fn receive(&self) -> Result<EventBatch, AppError>;
}

#[async_trait(?Send)]
pub trait WorkspaceEventSourcePort: Send + Sync {
    async fn connect(
        &self,
        workspace: &WorkspaceRecord,
    ) -> Result<Box<dyn WorkspaceEventStream>, AppError>;
}
