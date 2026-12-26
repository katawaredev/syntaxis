use dioxus::prelude::{ReadableExt, Signal, WritableExt};
use syntaxis_app_contracts::AppError;
use syntaxis_editor::{BufferStatus, ExternalChange, apply_editor_config};
use syntaxis_workspace::{ErrorCode, RelativePath, TextFile, WorkspaceError, WorkspaceRecord};

use crate::{FilesPorts, OpenDocument, files_error};

/// Maximum UTF-8 text document size accepted by the canonical Files controller.
pub const MAX_TEXT_BYTES: u64 = 4 * 1024 * 1024;

fn conflict(message: &str) -> AppError {
    files_error(WorkspaceError::new(ErrorCode::Conflict, message))
}

/// Reloads one open text document from its authoritative workspace source.
///
/// # Errors
///
/// Returns a typed path or workspace I/O error when the document cannot be read.
pub async fn reload_text_document(
    files: &FilesPorts,
    workspace: &WorkspaceRecord,
    path: &str,
    mut documents: Signal<Vec<OpenDocument>>,
) -> Result<(), AppError> {
    let relative = RelativePath::try_from(path.to_owned()).map_err(files_error)?;
    let Some((original, version)) = documents.peek().iter().find_map(|document| match document {
        OpenDocument::Text(buffer) if buffer.path == path => {
            Some((buffer.contents.clone(), buffer.version.clone()))
        }
        _ => None,
    }) else {
        return Ok(());
    };
    let file = files
        .files()
        .read_text(workspace, &relative, MAX_TEXT_BYTES)
        .await
        .map_err(files_error)?;
    if let Some(OpenDocument::Text(buffer)) = documents
        .write()
        .iter_mut()
        .find(|document| document.path() == path)
    {
        if buffer.contents != original || buffer.version != version || buffer.has_pending_save() {
            return Err(conflict(
                "The editor changed during reload. Your edits were kept.",
            ));
        }
        buffer.mark_saved(file.content, file.version);
    }
    Ok(())
}

/// Reconciles one open text buffer with an external workspace change.
///
/// Pending save echoes are ignored. Other read failures mark an existing buffer conflicted.
///
/// # Errors
///
/// Returns a typed workspace error when an existing buffer can no longer be read.
pub async fn reconcile_text_document(
    files: &FilesPorts,
    workspace: &WorkspaceRecord,
    path: &str,
    mut documents: Signal<Vec<OpenDocument>>,
) -> Result<ExternalChange, AppError> {
    let relative = RelativePath::try_from(path.to_owned()).map_err(files_error)?;
    match files
        .files()
        .read_text(workspace, &relative, MAX_TEXT_BYTES)
        .await
    {
        Ok(file) => {
            let outcome = match documents
                .write()
                .iter_mut()
                .find(|document| document.path() == path)
            {
                Some(OpenDocument::Text(buffer)) => {
                    buffer.reconcile_external(file.content, file.version)
                }
                Some(
                    OpenDocument::Image { .. }
                    | OpenDocument::Large { .. }
                    | OpenDocument::Unsupported { .. },
                )
                | None => ExternalChange::Unchanged,
            };
            Ok(outcome)
        }
        Err(error) => {
            let should_report = documents
                .write()
                .iter_mut()
                .find_map(|document| match document {
                    OpenDocument::Text(buffer) if buffer.path == path => {
                        if buffer.has_pending_save() {
                            Some(false)
                        } else {
                            buffer.status = BufferStatus::Conflict;
                            Some(true)
                        }
                    }
                    _ => None,
                })
                .unwrap_or(false);
            if should_report {
                Err(files_error(error))
            } else {
                Ok(ExternalChange::Unchanged)
            }
        }
    }
}

// Route tasks can be cancelled while the editor signals live on at the app root.
struct SaveGuard {
    documents: Signal<Vec<OpenDocument>>,
    id: usize,
    finished: bool,
}

impl Drop for SaveGuard {
    fn drop(&mut self) {
        if !self.finished
            && let Ok(mut open) = self.documents.try_write()
            && let Some(OpenDocument::Text(buffer)) = open
                .iter_mut()
                .find(|doc| matches!(doc, OpenDocument::Text(buffer) if buffer.owns_save(self.id)))
        {
            buffer.cancel_save();
        }
    }
}

/// Saves one text document against its last known disk contents and version.
///
/// The buffer enters a pending-save state before I/O. A failed compare-and-set write clears that
/// state and marks the buffer conflicted.
///
/// # Errors
///
/// Returns a typed path, version-conflict, or workspace I/O error.
pub async fn save_text_document(
    files: &FilesPorts,
    workspace: &WorkspaceRecord,
    path: &str,
    mut documents: Signal<Vec<OpenDocument>>,
) -> Result<(), AppError> {
    let relative = RelativePath::try_from(path.to_owned()).map_err(files_error)?;
    let (contents, baseline, id) = {
        let mut open = documents.write();
        let Some(OpenDocument::Text(buffer)) = open.iter_mut().find(|doc| doc.path() == path)
        else {
            return Ok(());
        };
        if buffer.has_pending_save() {
            return Err(conflict(
                "A save is already in progress. Try again when it finishes.",
            ));
        }
        let contents = apply_editor_config(&buffer.contents, &buffer.config);
        let baseline = TextFile {
            content: buffer.saved_contents.clone(),
            version: buffer.version.clone(),
        };
        let id = buffer.begin_save(contents.clone());
        (contents, baseline, id)
    };
    let mut guard = SaveGuard {
        documents,
        id,
        finished: false,
    };
    let result = files
        .files()
        .save_text(workspace, &relative, &contents, &baseline, MAX_TEXT_BYTES)
        .await;
    // A watcher may have already applied the write, or the tab may have reopened.
    guard.finished = true;
    if let Some(OpenDocument::Text(buffer)) = documents
        .write()
        .iter_mut()
        .find(|doc| matches!(doc, OpenDocument::Text(buffer) if buffer.owns_save(id)))
    {
        match &result {
            Ok(version) => buffer.finish_save(contents, version.clone()),
            Err(_) => {
                buffer.cancel_save();
                buffer.status = BufferStatus::Conflict;
            }
        }
    }
    result.map(|_| ()).map_err(files_error)
}

/// Saves selected dirty text documents sequentially, stopping at the first failure.
///
/// # Errors
///
/// Returns the first typed save error. Documents saved before that error retain their successful
/// clean state.
pub async fn save_text_documents(
    files: &FilesPorts,
    workspace: &WorkspaceRecord,
    paths: &[String],
    documents: Signal<Vec<OpenDocument>>,
) -> Result<(), AppError> {
    for path in paths {
        let is_dirty = documents.read().iter().any(
            |document| matches!(document, OpenDocument::Text(buffer) if buffer.path == path.as_str() && buffer.is_dirty()),
        );
        if is_dirty {
            save_text_document(files, workspace, path, documents).await?;
        }
    }
    Ok(())
}
