use serde::{Deserialize, Serialize};
use serde_json::Value;
use syntaxis_workspace::{
    RelativePath, WORKSPACE_ICON_CANDIDATES, WorkspaceIcon, WorkspaceId, WorkspaceRecord,
    WorkspaceTechnology as Technology, package_dependency_technologies, workspace_icon_mime,
};
use syntaxis_workspace_browser::read_project_file;
use wasm_bindgen_futures::JsFuture;
use web_sys::{FileSystemDirectoryHandle, Storage};

const CACHE_KEY: &str = "syntaxis.browser.project-metadata";
const MAX_CACHED_PROJECTS: usize = 32;
const MAX_ICON_BYTES: u64 = 8 * 1024;
const MAX_PACKAGE_BYTES: u64 = 64 * 1024;
const PACKAGE_MANAGERS: &[(Technology, &str, &[&str])] = &[
    (Technology::Bun, "bun@", &["bun.lock", "bun.lockb"]),
    (Technology::Pnpm, "pnpm@", &["pnpm-lock.yaml"]),
    (Technology::Yarn, "yarn@", &["yarn.lock"]),
];
const DOCKER_FILES: &[&str] = &[
    "Dockerfile",
    "compose.yaml",
    "compose.yml",
    "docker-compose.yaml",
    "docker-compose.yml",
];
const JUST_FILES: &[&str] = &["Justfile", "justfile"];
const TECHNOLOGY_FILES: &[(Technology, &[&str])] = &[
    (Technology::Vercel, &["vercel.json"]),
    (
        Technology::Vite,
        &["vite.config.js", "vite.config.mjs", "vite.config.ts"],
    ),
    (Technology::Dioxus, &["Dioxus.toml"]),
    (Technology::Rust, &["Cargo.toml"]),
    (Technology::Go, &["go.mod"]),
    (Technology::Python, &["pyproject.toml", "requirements.txt"]),
    (
        Technology::Typescript,
        &["tsconfig.json", "tsconfig.base.json"],
    ),
    (Technology::Composer, &["composer.json"]),
    (Technology::Django, &["manage.py"]),
];

#[derive(Deserialize, Eq, PartialEq, Serialize)]
pub(super) struct ProjectMetadata {
    id: WorkspaceId,
    technologies: Vec<Technology>,
    icon: Option<WorkspaceIcon>,
}

pub(super) async fn detect(id: WorkspaceId, root: &FileSystemDirectoryHandle) -> ProjectMetadata {
    let (package, markers, actions, icon) = futures::join!(
        read_package(root),
        find_markers(root),
        has_github_workflows(root),
        find_icon(root),
    );
    ProjectMetadata {
        id,
        technologies: detect_technologies(package.as_ref(), &markers, actions),
        icon,
    }
}

pub(super) fn apply(storage: &Storage, workspaces: &mut [WorkspaceRecord]) {
    let cache = load(storage);
    for workspace in workspaces {
        if let Some(metadata) = cache.iter().find(|metadata| metadata.id == workspace.id) {
            workspace
                .profile
                .technologies
                .clone_from(&metadata.technologies);
            if let Some(icon) = &metadata.icon {
                workspace.icon.clone_from(icon);
            }
        }
    }
}

pub(super) fn store(storage: &Storage, metadata: ProjectMetadata) {
    let mut cache = load(storage);
    if cache.first() == Some(&metadata) {
        return;
    }
    cache.retain(|entry| entry.id != metadata.id);
    cache.insert(0, metadata);
    cache.truncate(MAX_CACHED_PROJECTS);
    save(storage, &cache);
}

pub(super) fn forget(storage: &Storage, id: &WorkspaceId) {
    let mut cache = load(storage);
    let size = cache.len();
    cache.retain(|entry| &entry.id != id);
    if cache.len() != size {
        save(storage, &cache);
    }
}

fn load(storage: &Storage) -> Vec<ProjectMetadata> {
    storage
        .get_item(CACHE_KEY)
        .ok()
        .flatten()
        .and_then(|json| serde_json::from_str(&json).ok())
        .unwrap_or_default()
}

fn save(storage: &Storage, cache: &[ProjectMetadata]) {
    if let Ok(json) = serde_json::to_string(cache) {
        let _ = storage.set_item(CACHE_KEY, &json);
    }
}

async fn read_package(root: &FileSystemDirectoryHandle) -> Option<Value> {
    let path = RelativePath::try_from("package.json").ok()?;
    let file = read_project_file(root, &path, MAX_PACKAGE_BYTES)
        .await
        .ok()?;
    serde_json::from_slice(&file.content).ok()
}

async fn find_markers(root: &FileSystemDirectoryHandle) -> Vec<&'static str> {
    let names = PACKAGE_MANAGERS
        .iter()
        .flat_map(|(_, _, names)| names.iter().copied())
        .chain(DOCKER_FILES.iter().copied())
        .chain(JUST_FILES.iter().copied())
        .chain(
            TECHNOLOGY_FILES
                .iter()
                .flat_map(|(_, names)| names.iter().copied()),
        );
    futures::future::join_all(names.map(|name| async move {
        JsFuture::from(root.get_file_handle(name))
            .await
            .ok()
            .map(|_| name)
    }))
    .await
    .into_iter()
    .flatten()
    .collect()
}

async fn has_github_workflows(root: &FileSystemDirectoryHandle) -> bool {
    use wasm_bindgen::JsCast;

    let Ok(parent) = JsFuture::from(root.get_directory_handle(".github")).await else {
        return false;
    };
    let directory: FileSystemDirectoryHandle = parent.unchecked_into();
    JsFuture::from(directory.get_directory_handle("workflows"))
        .await
        .is_ok()
}

async fn find_icon(root: &FileSystemDirectoryHandle) -> Option<WorkspaceIcon> {
    let window = web_sys::window()?;
    for &name in WORKSPACE_ICON_CANDIDATES {
        let path = RelativePath::try_from(name).ok()?;
        let mime = workspace_icon_mime(name)?;
        if let Ok(file) = read_project_file(root, &path, MAX_ICON_BYTES).await {
            if file.content.is_empty() {
                continue;
            }
            let binary: String = file.content.into_iter().map(char::from).collect();
            let encoded = window.btoa(&binary).ok()?;
            return Some(WorkspaceIcon::Image {
                relative_path: name.into(),
                data_url: Some(format!("data:{mime};base64,{encoded}")),
            });
        }
    }
    None
}

fn detect_technologies(
    package: Option<&Value>,
    markers: &[&str],
    actions: bool,
) -> Vec<Technology> {
    let has = |names: &[&str]| names.iter().any(|name| markers.contains(name));
    let manager = package
        .and_then(|package| package["packageManager"].as_str())
        .unwrap_or_default();
    let mut technologies = Vec::new();
    if let Some((technology, ..)) = PACKAGE_MANAGERS
        .iter()
        .find(|(_, prefix, files)| has(files) || manager.starts_with(*prefix))
    {
        technologies.push(*technology);
    } else if package.is_some() {
        technologies.push(Technology::Npm);
    }

    let dependencies = [
        "dependencies",
        "devDependencies",
        "peerDependencies",
        "optionalDependencies",
    ]
    .into_iter()
    .filter_map(|key| package.and_then(|package| package[key].as_object()))
    .flat_map(|dependencies| dependencies.keys().map(String::as_str))
    .collect::<Vec<_>>();
    technologies.extend(
        [
            (has(DOCKER_FILES), Technology::Docker),
            (has(JUST_FILES), Technology::Just),
            (package.is_some(), Technology::Nodejs),
        ]
        .into_iter()
        .filter_map(|(present, technology)| present.then_some(technology)),
    );
    for technology in package_dependency_technologies(&dependencies)
        .chain(
            [
                (
                    dependencies
                        .iter()
                        .any(|name| name.starts_with("@storybook/")),
                    Technology::Storybook,
                ),
                (
                    dependencies
                        .iter()
                        .any(|name| *name == "tailwindcss" || name.starts_with("@tailwindcss/")),
                    Technology::Tailwind,
                ),
                (actions, Technology::GithubActions),
                (dependencies.contains(&"typescript"), Technology::Typescript),
            ]
            .into_iter()
            .filter_map(|(present, technology)| present.then_some(technology)),
        )
        .chain(
            TECHNOLOGY_FILES
                .iter()
                .filter_map(|(technology, files)| has(files).then_some(*technology)),
        )
    {
        if !technologies.contains(&technology) {
            technologies.push(technology);
        }
    }
    technologies
}
