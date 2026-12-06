use crate::WorkspaceTechnology as Technology;

/// Ordered workspace-relative paths for project images.
pub const WORKSPACE_ICON_CANDIDATES: &[&str] = &[
    "favicon.svg",
    "favicon.ico",
    "favicon.png",
    "public/favicon.svg",
    "public/favicon.ico",
    "public/favicon.png",
    "app/favicon.ico",
    "app/favicon.png",
    "app/icon.svg",
    "app/icon.png",
    "src/favicon.svg",
    "src/favicon.ico",
    "assets/icon.svg",
    "assets/icon.png",
    "assets/logo.svg",
    "assets/logo.png",
    ".idea/icon.svg",
];

/// MIME types supported by the shared project image component.
#[must_use]
pub fn workspace_icon_mime(path: &str) -> Option<&'static str> {
    match path.rsplit_once('.')?.1.to_ascii_lowercase().as_str() {
        "svg" => Some("image/svg+xml"),
        "png" => Some("image/png"),
        "ico" => Some("image/x-icon"),
        _ => None,
    }
}

/// Technologies declared by JavaScript package dependencies, in display order.
pub fn package_dependency_technologies(
    dependencies: &[impl AsRef<str>],
) -> impl Iterator<Item = Technology> + '_ {
    [
        ("next", Technology::Nextjs),
        ("react", Technology::React),
        ("vue", Technology::Vue),
        ("svelte", Technology::Svelte),
        ("@angular/core", Technology::Angular),
        ("astro", Technology::Astro),
        ("vite", Technology::Vite),
        ("@biomejs/biome", Technology::Biome),
        ("eslint", Technology::Eslint),
        ("prettier", Technology::Prettier),
        ("jest", Technology::Jest),
        ("vitest", Technology::Vitest),
        ("playwright", Technology::Playwright),
        ("prisma", Technology::Prisma),
        ("@prisma/client", Technology::Prisma),
        ("graphql", Technology::Graphql),
        ("firebase", Technology::Firebase),
        ("@supabase/supabase-js", Technology::Supabase),
        ("mongodb", Technology::Mongodb),
        ("mongoose", Technology::Mongodb),
        ("redis", Technology::Redis),
        ("ioredis", Technology::Redis),
        ("webpack", Technology::Webpack),
        ("rollup", Technology::Rollup),
    ]
    .into_iter()
    .filter_map(|(name, technology)| {
        dependencies
            .iter()
            .any(|dependency| dependency.as_ref() == name)
            .then_some(technology)
    })
}
