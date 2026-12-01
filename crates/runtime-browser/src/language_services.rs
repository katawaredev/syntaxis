use async_trait::async_trait;
use serde::Deserialize;
use syntaxis_app_contracts::{AppError, WorkspaceEventBus};
use syntaxis_module_files::{LanguageServiceConnection, LanguageServicesPort};
use syntaxis_workspace::WorkspaceRecord;

#[derive(Clone)]
pub(super) struct BrowserLanguageServices {
    pub events: WorkspaceEventBus,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Connection {
    endpoint: String,
    session_key: String,
}

#[async_trait(?Send)]
impl LanguageServicesPort for BrowserLanguageServices {
    async fn open(
        &self,
        workspace: &WorkspaceRecord,
        server_id: &str,
    ) -> Result<LanguageServiceConnection, AppError> {
        crate::kernel::watch(self.events.clone());
        let server = syntaxis_editor::language_server_by_id(server_id)
            .ok_or_else(|| crate::kernel::error("This language server is not supported"))?;
        let connection: Connection = crate::kernel::request(
            "languageService",
            (
                &workspace.id.0,
                serde_json::json!({
                    "id": server.id, "executable": server.executable, "args": server.arguments,
                }),
            ),
        )
        .await?;
        Ok(LanguageServiceConnection {
            server_id: server.id.into(),
            server_name: server.label.into(),
            endpoint: connection.endpoint,
            session_key: connection.session_key,
            root_uri: "file:///workspace/".into(),
        })
    }
}
