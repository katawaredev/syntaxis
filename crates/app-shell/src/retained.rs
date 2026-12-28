//! Workspace state that outlives the workspace route.

use std::collections::BTreeMap;

use dioxus::prelude::*;
use syntaxis_module_files::{FilesController, FilesUiState};

use crate::ActiveWorkspace;

/// One project's editor buffers and selected worktree.
#[derive(Clone, Copy, PartialEq)]
pub(crate) struct RetainedWorkspace {
    pub(crate) active: ActiveWorkspace,
    pub(crate) files_controller: FilesController,
    pub(crate) files_ui: FilesUiState,
}

/// Per-project state owned by the app root instead of the workspace route.
///
/// History navigation (browser Back, iOS swipe-back, Android Back) leaves a
/// workspace without asking. Keeping its state here preserves unsaved edits until
/// they are saved or discarded, or the tab closes. A project left with nothing
/// unsaved is cleared, so its next visit starts fresh as before.
#[derive(Clone, Copy, PartialEq)]
pub(crate) struct RetainedWorkspaces {
    owner: ScopeId,
    entries: Signal<BTreeMap<String, RetainedWorkspace>>,
}

pub(crate) fn use_retained_workspaces() -> RetainedWorkspaces {
    RetainedWorkspaces {
        owner: use_hook(dioxus::core::current_scope_id),
        entries: use_signal(BTreeMap::new),
    }
}

impl RetainedWorkspaces {
    /// Returns a project's state, creating it on the first visit.
    ///
    /// Entries are reused rather than dropped, so this stays bounded by the number
    /// of projects opened in the tab.
    pub(crate) fn state(mut self, slug: &str) -> RetainedWorkspace {
        if let Some(state) = self.entries.peek().get(slug) {
            return *state;
        }
        let state = RetainedWorkspace {
            active: ActiveWorkspace::new_in_scope(self.owner),
            files_controller: FilesController::new_in_scope(self.owner),
            files_ui: FilesUiState::new_in_scope(self.owner),
        };
        self.entries.write().insert(slug.to_owned(), state);
        state
    }

    /// Clears a project that was left without unsaved edits.
    pub(crate) fn leave(self, slug: &str) {
        if let Some(state) = self.entries.peek().get(slug).copied()
            && !state.files_controller.needs_retention()
        {
            Self::clear(&state);
        }
    }

    /// Drops a project's state, including unsaved edits, after the project is removed.
    pub(crate) fn discard(self, slug: &str) {
        if let Some(state) = self.entries.peek().get(slug).copied() {
            Self::clear(&state);
        }
    }

    fn clear(state: &RetainedWorkspace) {
        state.files_controller.reset();
        state.files_ui.reset();
        state.active.clear();
    }

    /// Returns whether a project holds unsaved edits.
    pub(crate) fn is_dirty(self, slug: &str) -> bool {
        self.entries
            .read()
            .get(slug)
            .is_some_and(|state| state.files_ui.has_dirty())
    }

    /// Returns whether any project holds unsaved edits.
    pub(crate) fn has_dirty(self) -> bool {
        self.entries
            .read()
            .values()
            .any(|state| state.files_ui.has_dirty())
    }
}
