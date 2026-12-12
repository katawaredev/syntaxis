use async_trait::async_trait;
use dioxus::prelude::document;
use syntaxis_app_contracts::{AppError, AppErrorCode, ErrorSource, RetryAdvice};
use syntaxis_module_terminal::TerminalSessionPort;
use syntaxis_terminal::SessionId;
use syntaxis_workspace::WorkspaceId;

#[derive(Clone, Copy, Debug, Default)]
pub struct BrowserTerminalSession;

#[async_trait(?Send)]
impl TerminalSessionPort for BrowserTerminalSession {
    async fn load(&self, workspace_id: &WorkspaceId) -> Result<Option<SessionId>, AppError> {
        storage_get(format!("syntaxis.terminal.active.{}", workspace_id.0))
            .await
            .map(|session| session.map(SessionId::new))
    }

    async fn save(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> Result<(), AppError> {
        storage_set(
            format!("syntaxis.terminal.active.{}", workspace_id.0),
            session_id.0.clone(),
        )
        .await
    }
}

async fn storage_get(key: String) -> Result<Option<String>, AppError> {
    let eval = document::eval(
        r"
        const key = await dioxus.recv();
        try {
            return globalThis.localStorage?.getItem(key) ?? null;
        } catch (error) {
            throw new Error(error instanceof Error ? error.message : String(error));
        }
        ",
    );
    eval.send(key).map_err(terminal_bridge_error)?;
    eval.join::<Option<String>>()
        .await
        .map_err(terminal_bridge_error)
}

async fn storage_set(key: String, value: String) -> Result<(), AppError> {
    let eval = document::eval(
        r"
        const [key, value] = await dioxus.recv();
        try {
            globalThis.localStorage?.setItem(key, value);
            return null;
        } catch (error) {
            return error instanceof Error ? error.message : String(error);
        }
        ",
    );
    eval.send((key, value)).map_err(terminal_bridge_error)?;
    match eval.join::<Option<String>>().await {
        Ok(None) => Ok(()),
        Ok(Some(message)) => Err(terminal_bridge_error(message)),
        Err(error) => Err(terminal_bridge_error(error)),
    }
}

fn terminal_bridge_error(error: impl std::fmt::Display) -> AppError {
    AppError::new(
        AppErrorCode::Internal,
        error.to_string(),
        RetryAdvice::AfterUserAction,
        ErrorSource::Terminal,
    )
}
