use std::{fs, process::Command};

use syntaxis_workspace::{
    ErrorCode, FileSession, WorkspaceRegistry, WorkspaceSection, WorkspaceSession,
    WorkspaceTechnology,
};
use tempfile::tempdir;

use crate::{RegistrationPolicy, WorkspaceRegistryStore};

#[test]
fn registry_persists_and_reports_missing_workspaces() {
    let data = tempdir().unwrap();
    let project = tempdir().unwrap();
    let registry = data.path().join("workspaces.json");
    let store = WorkspaceRegistryStore::open(&registry, RegistrationPolicy::Unrestricted).unwrap();
    let registered =
        futures_lite::future::block_on(store.register(project.path().to_str().unwrap())).unwrap();
    store
        .set_last_section(&registered.id, WorkspaceSection::Git)
        .unwrap();
    drop(store);

    let mut saved: serde_json::Value =
        serde_json::from_slice(&fs::read(&registry).unwrap()).unwrap();
    assert_eq!(saved["version"], 1);
    assert_eq!(saved["workspaces"][0]["id"], registered.id.0);
    assert!(saved["workspaces"][0].get("availability").is_none());
    saved["workspaces"][0]["profile"]["technologies"] =
        serde_json::json!(["retired_runtime", "vite"]);
    fs::write(&registry, serde_json::to_vec(&saved).unwrap()).unwrap();

    let project_path = project.keep();
    fs::remove_dir_all(project_path).unwrap();
    let reopened =
        WorkspaceRegistryStore::open(&registry, RegistrationPolicy::Unrestricted).unwrap();
    let records = futures_lite::future::block_on(reopened.list()).unwrap();
    assert_eq!(records[0].id, registered.id);
    assert_eq!(records[0].last_section, WorkspaceSection::Git);
    assert_eq!(
        records[0].profile.technologies,
        vec![WorkspaceTechnology::Vite]
    );
    assert_eq!(
        records[0].availability,
        syntaxis_workspace::WorkspaceAvailability::Checking
    );

    let records = reopened.list_with_availability().unwrap();
    assert_eq!(
        records[0].availability,
        syntaxis_workspace::WorkspaceAvailability::Missing
    );
}

#[test]
fn workspace_sessions_are_scoped_sanitized_and_removed_with_registration() {
    let data = tempdir().unwrap();
    let project = tempdir().unwrap();
    let registry = data.path().join("workspaces.json");
    let store = WorkspaceRegistryStore::open(&registry, RegistrationPolicy::Unrestricted).unwrap();
    let registered =
        futures_lite::future::block_on(store.register(project.path().to_str().unwrap())).unwrap();
    store
        .save_session(
            &registered.id,
            WorkspaceSession {
                files: FileSession {
                    tabs: vec![
                        "src/main.rs".into(),
                        "../escape".into(),
                        "src/main.rs".into(),
                    ],
                    active: Some("src/main.rs".into()),
                },
                ..WorkspaceSession::default()
            },
        )
        .unwrap();

    let session_path = data
        .path()
        .join("workspaces")
        .join(&registered.id.0)
        .join("session.json");
    assert!(session_path.is_file());
    assert_eq!(
        store.load_session(&registered.id).unwrap().files,
        FileSession {
            tabs: vec!["src/main.rs".into()],
            active: Some("src/main.rs".into()),
        }
    );

    futures_lite::future::block_on(store.remove(&registered.id)).unwrap();
    assert!(!session_path.exists());
}

#[test]
fn workspace_notes_are_kept_beside_the_session() {
    let data = tempdir().unwrap();
    let project = tempdir().unwrap();
    let registry = data.path().join("workspaces.json");
    let store = WorkspaceRegistryStore::open(&registry, RegistrationPolicy::Unrestricted).unwrap();
    let registered =
        futures_lite::future::block_on(store.register(project.path().to_str().unwrap())).unwrap();

    store
        .save_notes(&registered.id, "Remember this".into())
        .unwrap();

    let notes_path = data
        .path()
        .join("workspaces")
        .join(&registered.id.0)
        .join("notes.txt");
    assert_eq!(fs::read_to_string(notes_path).unwrap(), "Remember this");
    assert_eq!(store.load_notes(&registered.id).unwrap(), "Remember this");
}

#[test]
fn cleanup_lists_ignored_directories_once_and_removes_only_the_selection() {
    let data = tempdir().unwrap();
    let project = tempdir().unwrap();
    assert!(
        Command::new("git")
            .args(["init", "-q"])
            .current_dir(project.path())
            .status()
            .unwrap()
            .success()
    );
    fs::write(
        project.path().join(".gitignore"),
        "target/\nnode_modules/\n",
    )
    .unwrap();
    fs::create_dir(project.path().join("target")).unwrap();
    fs::write(project.path().join("target/output"), "build").unwrap();
    fs::create_dir(project.path().join("node_modules")).unwrap();
    fs::write(project.path().join("node_modules/package"), "cache").unwrap();

    let store = WorkspaceRegistryStore::open(
        data.path().join("workspaces.json"),
        RegistrationPolicy::Unrestricted,
    )
    .unwrap();
    let registered =
        futures_lite::future::block_on(store.register(project.path().to_str().unwrap())).unwrap();
    let entries = store.cleanup_entries(&registered.id).unwrap();
    assert!(
        entries
            .iter()
            .any(|entry| entry.path == "target" && entry.directory)
    );
    assert!(
        entries
            .iter()
            .any(|entry| entry.path == "node_modules" && entry.directory)
    );

    assert_eq!(
        store
            .cleanup_files(&registered.id, &["target".into()])
            .unwrap(),
        1
    );
    assert!(!project.path().join("target").exists());
    assert!(project.path().join("node_modules").exists());
}

#[test]
fn refreshing_a_workspace_recomputes_and_persists_its_profile() {
    let data = tempdir().unwrap();
    let project = tempdir().unwrap();
    let registry = data.path().join("workspaces.json");
    let store = WorkspaceRegistryStore::open(&registry, RegistrationPolicy::Unrestricted).unwrap();
    let registered =
        futures_lite::future::block_on(store.register(project.path().to_str().unwrap())).unwrap();
    assert!(registered.profile.languages.is_empty());

    fs::write(project.path().join("main.rs"), "fn main() {}\n").unwrap();
    let refreshed = store.refresh_profile(&registered.id).unwrap();
    assert!(
        refreshed
            .profile
            .languages
            .iter()
            .any(|language| language.name == "Rust")
    );
    drop(store);

    let reopened =
        WorkspaceRegistryStore::open(registry, RegistrationPolicy::Unrestricted).unwrap();
    let persisted = futures_lite::future::block_on(reopened.get(&registered.id)).unwrap();
    assert_eq!(persisted.profile, refreshed.profile);
}

#[cfg(unix)]
#[test]
fn allowlist_rejects_parent_and_symlink_escapes() {
    use std::os::unix::fs::symlink;

    let allowed = tempdir().unwrap();
    let outside = tempdir().unwrap();
    let link = allowed.path().join("escape");
    symlink(outside.path(), &link).unwrap();
    let store = WorkspaceRegistryStore::open_in_memory(RegistrationPolicy::Allowlisted {
        roots: vec![allowed.path().to_owned()],
    })
    .unwrap();

    let error = futures_lite::future::block_on(store.register(link.to_str().unwrap())).unwrap_err();
    assert_eq!(error.code, ErrorCode::OutsideAllowedRoot);
    let error = futures_lite::future::block_on(store.register(outside.path().to_str().unwrap()))
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::OutsideAllowedRoot);
}

#[test]
fn allowlisted_registry_hides_rows_created_by_an_unrestricted_runtime() {
    let data = tempdir().unwrap();
    let allowed = tempdir().unwrap();
    let outside = tempdir().unwrap();
    let registry = data.path().join("workspaces.json");
    let unrestricted =
        WorkspaceRegistryStore::open(&registry, RegistrationPolicy::Unrestricted).unwrap();
    let registered =
        futures_lite::future::block_on(unrestricted.register(outside.path().to_str().unwrap()))
            .unwrap();
    drop(unrestricted);

    let remote = WorkspaceRegistryStore::open(
        &registry,
        RegistrationPolicy::Allowlisted {
            roots: vec![allowed.path().to_owned()],
        },
    )
    .unwrap();

    assert!(
        futures_lite::future::block_on(remote.list())
            .unwrap()
            .is_empty()
    );
    let error = futures_lite::future::block_on(remote.get(&registered.id)).unwrap_err();
    assert_eq!(error.code, ErrorCode::OutsideAllowedRoot);
}
