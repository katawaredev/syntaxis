use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

use async_trait::async_trait;
use syntaxis_app_contracts::{AppError, AppErrorCode, ErrorSource, RetryAdvice};
use syntaxis_module_preview::{
    PreviewCandidate, PreviewConfig, PreviewConfigPort, PreviewLease, PreviewPort,
    PreviewProcessPort, PreviewProcessStatus, PreviewSession, PreviewTarget,
};
use syntaxis_terminal::RunCommand;
use syntaxis_workspace::WorkspaceRecord;
use syntaxis_workspace_browser::OpfsWorkspaceFiles;

pub(super) const GUEST_PREVIEW_ORIGIN: Option<&str> =
    option_env!("SYNTAXIS_BROWSER_PREVIEW_ORIGIN");

#[derive(serde::Deserialize)]
struct GuestLease {
    id: String,
    url: String,
}

#[derive(Clone, Default)]
pub struct BrowserPreviewAdapter {
    leases: Arc<Mutex<HashMap<String, u16>>>,
}

#[async_trait(?Send)]
impl PreviewPort for BrowserPreviewAdapter {
    async fn candidates(
        &self,
        _workspace: &WorkspaceRecord,
    ) -> Result<Vec<PreviewCandidate>, AppError> {
        Ok(Vec::new())
    }

    async fn open(
        &self,
        workspace: &WorkspaceRecord,
        target: PreviewTarget,
    ) -> Result<PreviewLease, AppError> {
        let PreviewTarget::Loopback { port } = target else {
            return Err(AppError::unsupported(
                "Browser Preview connects to ports in the Linux guest.",
                ErrorSource::Preview,
            ));
        };
        let origin = GUEST_PREVIEW_ORIGIN
            .filter(|origin| !origin.is_empty())
            .ok_or_else(|| {
                AppError::unsupported(
                    "An isolated Linux preview origin is not configured.",
                    ErrorSource::Preview,
                )
            })?;
        let guest: GuestLease =
            crate::kernel::request("openGuestPreview", (&workspace.id.0, port, origin))
                .await
                .map_err(as_preview_error)?;
        self.leases
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(guest.id.clone(), port);
        Ok(PreviewLease::ephemeral(guest.id, guest.url))
    }

    async fn resume(
        &self,
        _workspace: &WorkspaceRecord,
    ) -> Result<Option<PreviewSession>, AppError> {
        Ok(None)
    }

    async fn refresh(
        &self,
        workspace: &WorkspaceRecord,
        lease: &PreviewLease,
    ) -> Result<PreviewLease, AppError> {
        let port = self
            .leases
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(&lease.id)
            .copied()
            .ok_or_else(|| {
                AppError::new(
                    AppErrorCode::NotFound,
                    "The browser preview lease has expired.",
                    RetryAdvice::AfterUserAction,
                    ErrorSource::Preview,
                )
            })?;
        let next = self
            .open(workspace, PreviewTarget::Loopback { port })
            .await?;
        self.close(workspace, lease.clone()).await?;
        Ok(next)
    }

    async fn close(
        &self,
        _workspace: &WorkspaceRecord,
        lease: PreviewLease,
    ) -> Result<(), AppError> {
        let removed = self
            .leases
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&lease.id);
        if removed.is_some() {
            crate::kernel::request::<()>("closeGuestPreview", [&lease.id])
                .await
                .map_err(as_preview_error)?;
        }
        Ok(())
    }
}

fn as_preview_error(mut error: AppError) -> AppError {
    error.source = ErrorSource::Preview;
    error
}

pub(super) fn settings_key(workspace: &WorkspaceRecord) -> String {
    format!("syntaxis.browser.preview.{}", workspace.id.0)
}

#[async_trait(?Send)]
impl PreviewConfigPort for BrowserPreviewAdapter {
    async fn load(&self, workspace: &WorkspaceRecord) -> Result<PreviewConfig, AppError> {
        let stored = crate::files::browser_storage()
            .map_err(as_preview_error)?
            .get_item(&settings_key(workspace))
            .map_err(|_| preview_error("Could not read preview settings."))?;
        stored.map_or_else(
            || Ok(PreviewConfig::default()),
            |json| serde_json::from_str(&json).map_err(preview_error),
        )
    }

    async fn save(
        &self,
        workspace: &WorkspaceRecord,
        config: PreviewConfig,
    ) -> Result<(), AppError> {
        let json = serde_json::to_string(&config).map_err(preview_error)?;
        crate::files::browser_storage()
            .map_err(as_preview_error)?
            .set_item(&settings_key(workspace), &json)
            .map_err(|_| preview_error("Could not save preview settings."))
    }
}

fn preview_error(message: impl std::fmt::Display) -> AppError {
    as_preview_error(crate::kernel::error(message))
}

#[async_trait(?Send)]
impl PreviewProcessPort for BrowserPreviewAdapter {
    async fn commands(&self, workspace: &WorkspaceRecord) -> Result<Vec<RunCommand>, AppError> {
        crate::terminal::discover_commands(&OpfsWorkspaceFiles, workspace)
            .await
            .map_err(as_preview_error)
    }

    async fn status(&self, workspace: &WorkspaceRecord) -> Result<PreviewProcessStatus, AppError> {
        crate::kernel::request("guestPreviewStatus", [&workspace.id.0])
            .await
            .map_err(as_preview_error)
    }

    async fn start(
        &self,
        workspace: &WorkspaceRecord,
        start_command: &str,
        _stop_command: &str,
    ) -> Result<PreviewProcessStatus, AppError> {
        crate::kernel::request("startGuestPreview", (&workspace.id.0, start_command))
            .await
            .map_err(as_preview_error)
    }

    async fn stop(
        &self,
        workspace: &WorkspaceRecord,
        stop_command: &str,
    ) -> Result<PreviewProcessStatus, AppError> {
        crate::kernel::request("stopGuestPreview", (&workspace.id.0, stop_command))
            .await
            .map_err(as_preview_error)
    }
}
