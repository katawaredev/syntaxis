//! Browser-native workspace implementations.
//!
//! The initial backend uses the Origin Private File System through `web-sys`.
//! It deliberately contains no handwritten JavaScript bridge.
#[cfg(any(target_arch = "wasm32", test))]
mod error_codes;
#[cfg(target_arch = "wasm32")]
mod opfs;
#[cfg(target_arch = "wasm32")]
mod projects;
#[cfg(target_arch = "wasm32")]
mod search;
#[cfg(target_arch = "wasm32")]
mod storage;
#[cfg(target_arch = "wasm32")]
pub use opfs::{
    OpfsWorkspaceFiles, SavedDirectory, SelectedDirectory, delete_private_git_project,
    list_private_git_projects, local_directory_picker_supported, local_directory_removal_supported,
    private_git_project_directory, read_project_file, restore_local_directory,
    select_local_directory, select_private_project, set_private_workspace,
};
#[cfg(target_arch = "wasm32")]
pub use projects::{
    BROWSER_PROJECT_PREFIX, BrowserProject, ProjectEntry, create_project,
    create_project_with_entries, forget_project, list_projects, open_local_project, open_project,
    pick_local_project_parent, register_local_child, registered_project,
};
#[cfg(target_arch = "wasm32")]
pub use search::{BrowserSearchHit, search};
