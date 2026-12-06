use std::collections::HashSet;

use async_trait::async_trait;
use serde::Deserialize;
use syntaxis_app_contracts::{AppError, AppErrorCode, ErrorSource, RetryAdvice, WorkspaceEventBus};
use syntaxis_module_terminal::{
    TerminalCommandResult, TerminalCommandRunnerPort, TerminalCommandsPort, TerminalNetworkPort,
    TerminalNetworkSettings,
};
use syntaxis_terminal::{
    RunCommand, cargo_commands, django_commands, justfile_commands, makefile_commands,
    package_json_commands,
};
use syntaxis_workspace::{EntryKind, ErrorCode, RelativePath, WorkspaceFiles, WorkspaceRecord};
use syntaxis_workspace_browser::OpfsWorkspaceFiles;

use crate::{
    bridge::{BrowserBridge, ensure_bridge},
    kernel,
};

const MAX_COMMAND_MANIFEST_BYTES: u64 = 2 * 1024 * 1024;
const MAX_COMMANDS: usize = 200;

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

pub(super) async fn discover_commands(
    files: &OpfsWorkspaceFiles,
    workspace: &WorkspaceRecord,
) -> Result<Vec<RunCommand>, AppError> {
    let mut commands = Vec::new();
    if let Some(justfile) =
        read_manifest(files, workspace, &["Justfile", "justfile", ".justfile"]).await?
    {
        commands.extend(justfile_commands(&justfile));
    }
    if let Some(package) = read_manifest(files, workspace, &["package.json"]).await? {
        let mut lockfiles = Vec::new();
        for name in ["bun.lock", "bun.lockb", "pnpm-lock.yaml", "yarn.lock"] {
            if has_file(files, workspace, name).await? {
                lockfiles.push(name.to_owned());
            }
        }
        commands.extend(package_json_commands(&package, &lockfiles));
    }
    if let Some(makefile) =
        read_manifest(files, workspace, &["GNUmakefile", "Makefile", "makefile"]).await?
    {
        commands.extend(makefile_commands(&makefile));
    }
    if has_file(files, workspace, "Cargo.toml").await? {
        commands.extend(cargo_commands());
    }
    if has_file(files, workspace, "manage.py").await? {
        commands.extend(django_commands());
    }
    let mut seen = HashSet::new();
    Ok(commands
        .into_iter()
        .filter(|command| seen.insert(command.command.clone()))
        .take(MAX_COMMANDS)
        .collect())
}

async fn read_manifest(
    files: &OpfsWorkspaceFiles,
    workspace: &WorkspaceRecord,
    names: &[&str],
) -> Result<Option<String>, AppError> {
    for name in names {
        let path = RelativePath::try_from(*name).map_err(workspace_terminal_error)?;
        match files
            .read_text(workspace, &path, MAX_COMMAND_MANIFEST_BYTES)
            .await
        {
            Ok(file) => return Ok(Some(file.content)),
            Err(error)
                if matches!(
                    error.code,
                    ErrorCode::NotFound
                        | ErrorCode::InvalidPath
                        | ErrorCode::TooLarge
                        | ErrorCode::UnsupportedEncoding
                ) => {}
            Err(error) => return Err(workspace_terminal_error(error)),
        }
    }
    Ok(None)
}

async fn has_file(
    files: &OpfsWorkspaceFiles,
    workspace: &WorkspaceRecord,
    name: &str,
) -> Result<bool, AppError> {
    let path = RelativePath::try_from(name).map_err(workspace_terminal_error)?;
    match files.stat(workspace, &path).await {
        Ok(entry) => Ok(entry.kind == EntryKind::File),
        Err(error) if matches!(error.code, ErrorCode::NotFound | ErrorCode::InvalidPath) => {
            Ok(false)
        }
        Err(error) => Err(workspace_terminal_error(error)),
    }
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
