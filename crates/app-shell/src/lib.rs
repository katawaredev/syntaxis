//! Shared application shell, document head and routes.

mod active_workspace;
mod android;
pub use android::{AndroidShellPort, AndroidState};
mod head;
mod home_management;
mod notifications;
mod project_templates;
mod query;
mod retained;
mod route;
mod services;
mod shell;
mod workspaces;

pub use active_workspace::{ActiveWorkspace, use_active_workspace};
pub use head::{AppHead, FAVICON, GEIST_FONT, use_app_services};
pub use notifications::{NotificationCenter, NotificationPort, NotificationSocket};
pub use project_templates::ProjectTemplate;
pub use query::AiQuery;
pub use route::{Route, SyntaxisApp};
pub use services::AppServices;
pub use shell::WorkspaceShellFrame;
pub use syntaxis_app_contracts::AiSettingsSection;
pub use syntaxis_module_files::FilesQuery;
pub use syntaxis_module_terminal::TerminalQuery;
pub use workspaces::{
    AuthAction, ProjectStarter, RuntimeStatusPort, WorkspaceCatalogPort, WorkspaceCloneEvent,
    WorkspaceClonePort, WorkspaceCloneStream, WorkspaceEventSourcePort, WorkspaceEventStream,
    WorkspaceFolderPort, WorkspaceLocalParent, WorkspaceManagementPort, WorkspaceProjectForm,
    WorkspaceProjectPort,
};
