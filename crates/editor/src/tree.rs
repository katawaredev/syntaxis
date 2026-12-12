use std::collections::{BTreeMap, BTreeSet};

use syntaxis_workspace::{EntryKind, FileEntry};

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ExplorerNode {
    pub entry: FileEntry,
    pub depth: usize,
    pub expanded: bool,
    pub ignored: bool,
}

#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct ExplorerTree {
    directories: BTreeMap<String, Vec<FileEntry>>,
    expanded: BTreeSet<String>,
}

struct FlattenOptions<'a> {
    search: &'a str,
    git_paths: Option<&'a BTreeSet<String>>,
    ignored_paths: &'a BTreeSet<String>,
    show_ignored: bool,
    expand_all: bool,
}

impl ExplorerTree {
    pub fn replace_directory(&mut self, path: &str, entries: Vec<FileEntry>) {
        self.directories.insert(path.to_owned(), entries);
    }

    pub fn toggle(&mut self, path: &str) -> bool {
        if self.expanded.remove(path) {
            false
        } else {
            self.expanded.insert(path.to_owned());
            true
        }
    }

    pub fn expand(&mut self, path: &str) {
        self.expanded.insert(path.to_owned());
    }

    pub fn is_loaded(&self, path: &str) -> bool {
        self.directories.contains_key(path)
    }

    pub fn flattened(
        &self,
        search: &str,
        git_paths: Option<&BTreeSet<String>>,
        ignored_paths: &BTreeSet<String>,
        show_ignored: bool,
    ) -> Vec<ExplorerNode> {
        self.flattened_with_expansion(search, git_paths, ignored_paths, show_ignored, false)
    }

    pub fn flattened_with_expansion(
        &self,
        search: &str,
        git_paths: Option<&BTreeSet<String>>,
        ignored_paths: &BTreeSet<String>,
        show_ignored: bool,
        expand_all: bool,
    ) -> Vec<ExplorerNode> {
        let search = search.trim().to_ascii_lowercase();
        let mut result = Vec::new();
        let options = FlattenOptions {
            search: &search,
            git_paths,
            ignored_paths,
            show_ignored,
            expand_all,
        };
        self.push_directory("", 0, &options, &mut result);
        result
    }

    fn push_directory(
        &self,
        directory: &str,
        depth: usize,
        options: &FlattenOptions<'_>,
        result: &mut Vec<ExplorerNode>,
    ) {
        let Some(entries) = self.directories.get(directory) else {
            return;
        };
        for entry in entries {
            let path = entry.path.as_str();
            let is_directory = entry.kind == EntryKind::Directory;
            let ignored = path_is_ignored(path, options.ignored_paths);
            if path == ".git" || path.starts_with(".git/") || (ignored && !options.show_ignored) {
                continue;
            }
            if let Some(paths) = options.git_paths
                && !paths.contains(path)
                && !(is_directory && has_changed_descendant(paths, path))
            {
                // No descendant can pass the Git filter, even in expand-all mode.
                continue;
            }
            if options.search.is_empty() || path.to_ascii_lowercase().contains(options.search) {
                result.push(ExplorerNode {
                    entry: entry.clone(),
                    depth,
                    expanded: is_directory && (options.expand_all || self.expanded.contains(path)),
                    ignored,
                });
            }
            if is_directory
                && (options.expand_all
                    || self.expanded.contains(path)
                    || !options.search.is_empty())
            {
                self.push_directory(path, depth + 1, options, result);
            }
        }
    }
}

fn has_changed_descendant(paths: &BTreeSet<String>, directory: &str) -> bool {
    // Descendants are contiguous in lexical order. Include the slash so that
    // "src-old" cannot hide or be mistaken for a match under "src".
    let prefix = format!("{directory}/");
    paths
        .range::<str, _>((
            std::ops::Bound::Included(prefix.as_str()),
            std::ops::Bound::Unbounded,
        ))
        .next()
        .is_some_and(|candidate| candidate.starts_with(&prefix))
}

/// Check only the path and its ancestors, without allocating parent strings.
pub fn path_is_ignored<T>(mut path: &str, ignored: &BTreeSet<T>) -> bool
where
    T: std::borrow::Borrow<str> + Ord,
{
    if ignored.is_empty() {
        return false;
    }
    loop {
        if ignored.contains(path) {
            return true;
        }
        let Some((parent, _)) = path.rsplit_once('/') else {
            return false;
        };
        path = parent;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use syntaxis_workspace::RelativePath;

    fn entry(path: &str, kind: EntryKind) -> FileEntry {
        FileEntry {
            path: RelativePath::try_from(path).unwrap(),
            name: path.rsplit('/').next().unwrap().into(),
            kind,
            size: 0,
            version: None,
        }
    }

    #[test]
    fn flattening_only_descends_into_expanded_directories() {
        let mut tree = ExplorerTree::default();
        tree.replace_directory("", vec![entry("src", EntryKind::Directory)]);
        tree.replace_directory("src", vec![entry("src/main.rs", EntryKind::File)]);
        assert_eq!(tree.flattened("", None, &BTreeSet::new(), false).len(), 1);
        tree.expand("src");
        assert_eq!(tree.flattened("", None, &BTreeSet::new(), false).len(), 2);
    }

    #[test]
    fn view_only_expansion_does_not_change_tree_state() {
        let mut tree = ExplorerTree::default();
        tree.replace_directory("", vec![entry("src", EntryKind::Directory)]);
        tree.replace_directory("src", vec![entry("src/main.rs", EntryKind::File)]);

        assert_eq!(
            tree.flattened_with_expansion("", None, &BTreeSet::new(), false, true)
                .len(),
            2
        );
        assert_eq!(tree.flattened("", None, &BTreeSet::new(), false).len(), 1);
    }

    #[test]
    fn changed_only_keeps_ancestors_and_respects_directory_boundaries() {
        let mut tree = ExplorerTree::default();
        tree.replace_directory(
            "",
            vec![
                entry("lib", EntryKind::Directory),
                entry("src", EntryKind::Directory),
                entry("src-old", EntryKind::Directory),
            ],
        );
        tree.replace_directory(
            "src",
            vec![
                entry("src/code.rs", EntryKind::File),
                entry("src/clean.rs", EntryKind::File),
            ],
        );
        let changed = BTreeSet::from([
            "lib-extra/file".to_owned(),
            "src-old.txt".to_owned(),
            "src/code.rs".to_owned(),
        ]);
        let nodes =
            tree.flattened_with_expansion("", Some(&changed), &BTreeSet::new(), false, true);
        assert_eq!(
            nodes
                .iter()
                .map(|node| node.entry.path.as_str())
                .collect::<Vec<_>>(),
            ["src", "src/code.rs"]
        );
    }

    #[test]
    fn ignored_paths_match_whole_components_at_any_depth() {
        let ignored = BTreeSet::from(["build/cache", "out"]);
        assert!(path_is_ignored("build/cache/a/b", &ignored));
        assert!(path_is_ignored("out", &ignored));
        assert!(!path_is_ignored("build/cached/a", &ignored));
        assert!(!path_is_ignored("src/out", &ignored));
    }

    #[test]
    fn ignored_directories_are_hidden_or_marked_with_their_children() {
        let mut tree = ExplorerTree::default();
        tree.replace_directory("", vec![entry("target", EntryKind::Directory)]);
        tree.replace_directory("target", vec![entry("target/app", EntryKind::File)]);
        tree.expand("target");
        let ignored = BTreeSet::from(["target".to_owned()]);

        assert!(tree.flattened("", None, &ignored, false).is_empty());
        assert!(
            tree.flattened("", None, &ignored, true)
                .iter()
                .all(|node| node.ignored)
        );
    }
}
