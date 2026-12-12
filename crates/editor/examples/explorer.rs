//! Measure tree projection in isolation. See docs/testing.md for the fixture.
use std::{collections::BTreeSet, hint::black_box, time::Instant};
use syntaxis_editor::ExplorerTree;
use syntaxis_workspace::{EntryKind, FileEntry, RelativePath};

fn entry(name: String, kind: EntryKind) -> FileEntry {
    FileEntry {
        path: RelativePath::try_from(name.as_str()).expect("valid fixture path"),
        name,
        kind,
        size: 0,
        version: None,
    }
}

#[allow(
    clippy::print_stdout,
    reason = "The example reports benchmark results to stdout."
)]
fn main() {
    let mut tree = ExplorerTree::default();
    let directories = (0..1000)
        .map(|i| entry(format!("dir{i:04}"), EntryKind::Directory))
        .collect();
    tree.replace_directory("", directories);
    let mut changes = BTreeSet::new();
    for i in 0..1000 {
        let dir = format!("dir{i:04}");
        let files = (0..10)
            .map(|j| entry(format!("{dir}/file{j}"), EntryKind::File))
            .collect();
        tree.replace_directory(&dir, files);
        if i % 2 == 0 {
            changes.insert(format!("{dir}/file1"));
        }
    }
    let ignored = (0..250).map(|i| format!("dir{:04}/file2", i * 3)).collect();

    for (label, filter, rows) in [("changed", Some(&changes), 1000), ("all", None, 10_750)] {
        let project = || tree.flattened_with_expansion("", filter, &ignored, false, true);
        assert_eq!(
            project().len(),
            rows,
            "{label} projection should contain the expected rows"
        );
        let mut samples = [0; 15];
        for sample in &mut samples {
            let start = Instant::now();
            assert_eq!(
                black_box(project()).len(),
                rows,
                "{label} projection should contain the expected rows"
            );
            *sample = start.elapsed().as_micros();
        }
        samples.sort_unstable();
        println!("{label} ({rows} rows) median {} µs", samples[7]);
    }
}
