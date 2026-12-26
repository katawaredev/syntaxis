use syntaxis_workspace::FileVersion;

use crate::EditorConfig;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum BufferStatus {
    Clean,
    Dirty,
    Conflict,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ExternalChange {
    Unchanged,
    Reload,
    Conflict,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EditorBuffer {
    pub path: String,
    pub saved_contents: String,
    pub contents: String,
    pub version: FileVersion,
    pub status: BufferStatus,
    pub config: EditorConfig,
    pending_save: Option<PendingSave>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct PendingSave {
    id: usize,
    output: String,
    // Only needed when EditorConfig changed the text written to disk.
    original: Option<String>,
}

impl EditorBuffer {
    pub fn open(
        path: impl Into<String>,
        contents: String,
        version: FileVersion,
        config: EditorConfig,
    ) -> Self {
        Self {
            path: path.into(),
            saved_contents: contents.clone(),
            contents,
            version,
            status: BufferStatus::Clean,
            config,
            pending_save: None,
        }
    }

    pub fn edit(&mut self, contents: String) {
        self.contents = contents;
        self.update_status();
    }

    pub fn apply_edits(&mut self, edits: &[(usize, usize, String)]) -> bool {
        self.apply_transaction(
            edits
                .iter()
                .map(|(start, end, text)| (*start, *end, text.as_str())),
        )
    }

    pub fn apply_transaction<'a>(
        &mut self,
        edits: impl Iterator<Item = (usize, usize, &'a str)>,
    ) -> bool {
        if !crate::apply_editor_transaction(&mut self.contents, edits) {
            return false;
        }
        self.update_status();
        true
    }

    fn update_status(&mut self) {
        self.status = if self.contents == self.saved_contents {
            BufferStatus::Clean
        } else {
            BufferStatus::Dirty
        };
    }

    pub fn mark_saved(&mut self, contents: String, version: FileVersion) {
        self.contents.clone_from(&contents);
        self.saved_contents = contents;
        self.version = version;
        self.status = BufferStatus::Clean;
        self.pending_save = None;
    }

    /// Returns an operation ID that follows the buffer across tab renames.
    pub fn begin_save(&mut self, contents: String) -> usize {
        use std::sync::atomic::{AtomicUsize, Ordering};
        static NEXT_SAVE: AtomicUsize = AtomicUsize::new(0);
        let id = NEXT_SAVE.fetch_add(1, Ordering::Relaxed);
        self.pending_save = Some(PendingSave {
            id,
            original: (self.contents != contents).then(|| self.contents.clone()),
            output: contents,
        });
        id
    }

    pub fn owns_save(&self, id: usize) -> bool {
        self.pending_save.as_ref().is_some_and(|save| save.id == id)
    }

    pub fn finish_save(&mut self, contents: String, version: FileVersion) {
        if let Some(pending) = self.pending_save.take()
            && pending.output == contents
            && pending.original.as_ref() == Some(&self.contents)
        {
            self.contents.clone_from(&contents);
        }
        self.saved_contents = contents;
        self.version = version;
        self.update_status();
    }

    pub fn cancel_save(&mut self) {
        self.pending_save = None;
    }

    pub fn has_pending_save(&self) -> bool {
        self.pending_save.is_some()
    }

    pub fn revert(&mut self) {
        self.contents.clone_from(&self.saved_contents);
        self.status = BufferStatus::Clean;
    }

    pub fn reconcile_external(&mut self, contents: String, version: FileVersion) -> ExternalChange {
        if self
            .pending_save
            .as_ref()
            .is_some_and(|pending| pending.output == contents)
        {
            self.finish_save(contents, version);
            return ExternalChange::Unchanged;
        }
        if contents == self.saved_contents {
            self.version = version;
            return ExternalChange::Unchanged;
        }
        if contents == self.contents || self.status == BufferStatus::Clean {
            self.mark_saved(contents, version);
            return ExternalChange::Reload;
        }

        self.status = BufferStatus::Conflict;
        ExternalChange::Conflict
    }

    pub fn rename(&mut self, path: impl Into<String>) {
        self.path = path.into();
    }

    pub fn is_dirty(&self) -> bool {
        self.status != BufferStatus::Clean
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn version(length: u64, modified_unix_nanos: u128) -> FileVersion {
        FileVersion {
            length,
            modified_unix_nanos,
        }
    }

    #[test]
    fn editing_and_reverting_preserve_the_saved_snapshot() {
        let mut buffer = EditorBuffer::open(
            "src/main.rs",
            "old".into(),
            version(3, 1),
            EditorConfig::default(),
        );
        buffer.edit("new".into());
        assert_eq!(buffer.status, BufferStatus::Dirty);
        buffer.revert();
        assert_eq!(buffer.contents, "old");
        assert_eq!(buffer.status, BufferStatus::Clean);
    }

    #[test]
    fn external_changes_ignore_own_saves_and_conflict_only_with_unsaved_work() {
        let mut clean = EditorBuffer::open(
            "file.txt",
            "old".into(),
            version(3, 1),
            EditorConfig::default(),
        );
        assert_eq!(
            clean.reconcile_external("external".into(), version(8, 2)),
            ExternalChange::Reload
        );
        assert_eq!(clean.contents, "external");

        clean.edit("mine".into());
        clean.begin_save("mine".into());
        clean.edit("mine, still typing".into());
        assert_eq!(
            clean.reconcile_external("mine".into(), version(4, 3)),
            ExternalChange::Unchanged
        );
        assert_eq!(clean.status, BufferStatus::Dirty);
        assert_eq!(clean.saved_contents, "mine");

        assert_eq!(
            clean.reconcile_external("someone else's edit".into(), version(20, 4)),
            ExternalChange::Conflict
        );
        assert_eq!(clean.status, BufferStatus::Conflict);
        assert_eq!(clean.contents, "mine, still typing");
    }

    #[test]
    fn save_identity_survives_rename_but_not_reopening_the_same_path() {
        let mut buffer = EditorBuffer::open(
            "file.txt",
            "old".into(),
            version(3, 1),
            EditorConfig::default(),
        );
        let mut reopened = buffer.clone();
        let id = buffer.begin_save("next".into());
        buffer.rename("other.txt");
        reopened.begin_save("next".into());
        assert!(buffer.owns_save(id));
        assert!(!reopened.owns_save(id));
        buffer.cancel_save();
        assert!(!buffer.owns_save(id));
    }

    #[test]
    fn formatted_save_applies_only_to_the_original_text() {
        let mut buffer = EditorBuffer::open(
            "file.txt",
            "old".into(),
            version(3, 1),
            EditorConfig::default(),
        );
        buffer.edit("new".into());
        buffer.begin_save("new\n".into());
        buffer.finish_save("new\n".into(), version(4, 2));
        assert_eq!(buffer.contents, "new\n");
        assert!(!buffer.is_dirty());

        buffer.edit("next".into());
        buffer.begin_save("next\n".into());
        buffer.edit("still typing".into());
        buffer.reconcile_external("next\n".into(), version(5, 3));
        buffer.finish_save("next\n".into(), version(5, 3));
        assert_eq!(buffer.contents, "still typing");
        assert!(buffer.is_dirty());
    }

    #[test]
    fn finishing_a_save_does_not_overwrite_edits_made_while_it_was_running() {
        let mut buffer = EditorBuffer::open(
            "file.txt",
            "old".into(),
            version(3, 1),
            EditorConfig::default(),
        );
        buffer.edit("saved snapshot".into());
        buffer.begin_save("saved snapshot".into());
        buffer.edit("newer local edit".into());

        buffer.finish_save("saved snapshot".into(), version(14, 2));

        assert_eq!(buffer.contents, "newer local edit");
        assert_eq!(buffer.saved_contents, "saved snapshot");
        assert_eq!(buffer.status, BufferStatus::Dirty);
    }

    #[test]
    fn editor_transactions_apply_utf16_offsets_and_multiple_changes() {
        let mut buffer = EditorBuffer::open(
            "file.txt",
            "a😀bc".into(),
            version(7, 1),
            EditorConfig::default(),
        );
        assert!(buffer.apply_edits(&[(1, 3, "🙂".into()), (4, 5, "d".into()),]));
        assert_eq!(buffer.contents, "a🙂bd");
        assert_eq!(buffer.status, BufferStatus::Dirty);
    }

    #[test]
    fn editor_transactions_reject_offsets_inside_surrogate_pairs() {
        let mut buffer = EditorBuffer::open(
            "file.txt",
            "😀".into(),
            version(4, 1),
            EditorConfig::default(),
        );
        assert!(!buffer.apply_edits(&[(1, 2, String::new())]));
        assert_eq!(buffer.contents, "😀");
    }
}
