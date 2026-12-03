use std::collections::HashSet;

use async_trait::async_trait;
use serde::Deserialize;
use syntaxis_app_contracts::{AppError, AppErrorCode, ErrorSource, RetryAdvice, WorkspaceEventBus};
use syntaxis_module_terminal::{
    TerminalCommandResult, TerminalCommandRunnerPort, TerminalCommandsPort, TerminalNetworkPort,
    TerminalNetworkSettings,
};
use syntaxis_terminal::{RunCommand, justfile_commands, makefile_commands, package_json_commands};
use syntaxis_workspace::{EntryKind, RelativePath, WorkspaceFiles, WorkspaceRecord};
use syntaxis_workspace_browser::OpfsWorkspaceFiles;

use crate::{
    bridge::{BrowserBridge, ensure_bridge},
    kernel,
};

const MAX_COMMAND_MANIFEST_BYTES: u64 = 512 * 1024;

#[derive(Clone)]
pub struct BrowserTerminalAdapter {
    pub(super) events: WorkspaceEventBus,
}

#[derive(Deserialize)]
struct NetworkSettings {
    relay: String,
    demo: Option<String>,
}

#[async_trait(?Send)]
impl TerminalNetworkPort for BrowserTerminalAdapter {
    async fn load(&self) -> Result<TerminalNetworkSettings, AppError> {
        let settings: NetworkSettings = kernel::request("networkSettings", [] as [&str; 0]).await?;
        Ok(TerminalNetworkSettings {
            relay: settings.relay,
            demo: settings.demo,
        })
    }

    async fn save(&self, relay: &str) -> Result<String, AppError> {
        kernel::request("saveRelay", [relay]).await
    }
}

impl BrowserTerminalAdapter {
    pub fn new(_files: OpfsWorkspaceFiles, events: WorkspaceEventBus) -> Self {
        Self { events }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CommandResult {
    stdout: String,
    stderr: String,
    exit_code: i32,
}

#[async_trait(?Send)]
impl TerminalCommandRunnerPort for BrowserTerminalAdapter {
    async fn ready(&self) -> Result<(), AppError> {
        ensure_bridge(BrowserBridge::Kernel)
            .await
            .map_err(browser_terminal_unavailable)?;
        kernel::watch(self.events.clone());
        Ok(())
    }

    async fn execute(
        &self,
        workspace: &WorkspaceRecord,
        command: &str,
    ) -> Result<TerminalCommandResult, AppError> {
        self.ready().await?;
        let result: CommandResult = kernel::request("execute", (&workspace.id.0, command)).await?;
        Ok(TerminalCommandResult {
            stdout: result.stdout,
            stderr: result.stderr,
            exit_code: result.exit_code,
            changes: Vec::new(),
            reconciliation_succeeded: true,
        })
    }

    fn cancel(&self) -> Result<(), AppError> {
        kernel::cancel();
        Ok(())
    }
}

#[async_trait(?Send)]
impl TerminalCommandsPort for BrowserTerminalAdapter {
    async fn list(&self, workspace: &WorkspaceRecord) -> Result<Vec<RunCommand>, AppError> {
        discover_commands(&OpfsWorkspaceFiles, workspace).await
    }
    async fn refresh(&self, workspace: &WorkspaceRecord) -> Result<Vec<RunCommand>, AppError> {
        discover_commands(&OpfsWorkspaceFiles, workspace).await
    }
}

async fn discover_commands(
    files: &OpfsWorkspaceFiles,
    workspace: &WorkspaceRecord,
) -> Result<Vec<RunCommand>, AppError> {
    let entries = files
        .list(workspace, &RelativePath::root())
        .await
        .map_err(workspace_terminal_error)?;
    let sibling_names = entries
        .iter()
        .map(|entry| entry.name.clone())
        .collect::<Vec<_>>();
    let mut commands = vec![RunCommand {
        id: "browser:linux-status".to_owned(),
        label: "Linux · system information".to_owned(),
        command: "uname -a; df -h; command -v apk".to_owned(),
        custom: false,
    }];
    let mut seen = HashSet::new();
    for entry in entries {
        if entry.kind != EntryKind::File {
            continue;
        }
        let detected = match entry.name.as_str() {
            "package.json" => files
                .read_text(workspace, &entry.path, MAX_COMMAND_MANIFEST_BYTES)
                .await
                .map(|file| package_json_commands(&file.content, &sibling_names)),
            "Justfile" | "justfile" | ".justfile" => files
                .read_text(workspace, &entry.path, MAX_COMMAND_MANIFEST_BYTES)
                .await
                .map(|file| justfile_commands(&file.content)),
            "GNUmakefile" | "Makefile" | "makefile" => files
                .read_text(workspace, &entry.path, MAX_COMMAND_MANIFEST_BYTES)
                .await
                .map(|file| makefile_commands(&file.content)),
            _ => continue,
        }
        .map_err(workspace_terminal_error)?;
        for command in detected {
            if seen.insert(command.command.clone()) {
                commands.push(command);
            }
        }
    }
    Ok(commands)
}

fn workspace_terminal_error(error: syntaxis_workspace::WorkspaceError) -> AppError {
    let mut error = AppError::from(error);
    error.source = ErrorSource::Terminal;
    error
}

fn browser_terminal_unavailable(message: String) -> AppError {
    AppError::new(
        AppErrorCode::Offline,
        message,
        RetryAdvice::Backoff,
        ErrorSource::Terminal,
    )
}
