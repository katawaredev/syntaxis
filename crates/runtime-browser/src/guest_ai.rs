use async_trait::async_trait;
use dioxus::prelude::document;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use syntaxis_app_contracts::{AppError, AppErrorCode, ErrorSource, RetryAdvice};
use syntaxis_module_ai::{
    AiAuthFlow, AiConversation, AiConversationMatch, AiConversationPort, AiConversationSummary,
    AiEvent, AiEventStream, AiModel, AiModelPort, AiPrompt, AiProviderAccount, AiProviderAuthKind,
    AiProviderAuthPort, AiThinkingLevel,
};
use syntaxis_workspace::WorkspaceRecord;

use crate::kernel;

#[derive(Clone, Copy)]
pub(super) struct GuestAi;

#[derive(Serialize)]
pub(super) struct GuestWorkspace<'a> {
    pub id: &'a str,
    pub slug: &'a str,
    pub name: &'a str,
}

impl<'a> From<&'a WorkspaceRecord> for GuestWorkspace<'a> {
    fn from(value: &'a WorkspaceRecord) -> Self {
        Self {
            id: &value.id.0,
            slug: &value.slug,
            name: &value.name,
        }
    }
}

fn error(problem: impl std::fmt::Display) -> AppError {
    AppError::new(
        AppErrorCode::Internal,
        problem.to_string(),
        RetryAdvice::AfterUserAction,
        ErrorSource::Ai,
    )
}

async fn call<T: DeserializeOwned>(
    workspace: &WorkspaceRecord,
    operation: &str,
    id: Option<&str>,
    value: impl Serialize,
) -> Result<T, AppError> {
    kernel::request(
        "aiOperation",
        (GuestWorkspace::from(workspace), operation, id, value),
    )
    .await
    .map_err(as_ai)
}

async fn auth<T: DeserializeOwned>(args: impl Serialize) -> Result<T, AppError> {
    kernel::request("aiProviderAuth", args).await.map_err(as_ai)
}

/// Reports a Linux bridge error as an AI error, keeping its code.
fn as_ai(problem: AppError) -> AppError {
    AppError {
        source: ErrorSource::Ai,
        ..problem
    }
}

#[async_trait(?Send)]
impl AiProviderAuthPort for GuestAi {
    fn credential_storage_notice(&self) -> Option<&'static str> {
        Some("Pi saves credentials on this project's Linux disk in your browser.")
    }

    async fn list(&self, workspace: &WorkspaceRecord) -> Result<Vec<AiProviderAccount>, AppError> {
        auth((&workspace.id.0, "list")).await
    }

    async fn start(
        &self,
        workspace: &WorkspaceRecord,
        provider_id: &str,
        kind: AiProviderAuthKind,
    ) -> Result<AiAuthFlow, AppError> {
        auth((&workspace.id.0, "start", provider_id, kind)).await
    }

    async fn status(
        &self,
        workspace: &WorkspaceRecord,
        flow_id: &str,
    ) -> Result<AiAuthFlow, AppError> {
        auth((&workspace.id.0, "status", flow_id)).await
    }

    async fn respond(
        &self,
        workspace: &WorkspaceRecord,
        flow_id: &str,
        prompt_id: u64,
        answer: &str,
    ) -> Result<(), AppError> {
        auth((&workspace.id.0, "respond", flow_id, prompt_id, answer)).await
    }

    async fn cancel(&self, workspace: &WorkspaceRecord, flow_id: &str) -> Result<(), AppError> {
        auth((&workspace.id.0, "cancel", flow_id)).await
    }

    async fn logout(&self, workspace: &WorkspaceRecord, provider_id: &str) -> Result<(), AppError> {
        auth((&workspace.id.0, "logout", provider_id)).await
    }
}

struct GuestStream(document::Eval);

impl Drop for GuestStream {
    fn drop(&mut self) {
        let _ = self.0.send(true);
    }
}

#[derive(Deserialize)]
struct Frame {
    event: Option<AiEvent>,
    error: Option<String>,
    #[serde(default)]
    kind: Option<String>,
}

#[async_trait(?Send)]
impl AiEventStream for GuestStream {
    async fn receive(&mut self) -> Result<Option<AiEvent>, AppError> {
        let frame = self.0.recv::<Frame>().await.map_err(error)?;
        if let Some(error_message) = frame.error {
            return Err(kernel::classify(
                error_message,
                frame.kind.as_deref(),
                ErrorSource::Ai,
            ));
        }
        Ok(frame.event)
    }
}

async fn stream(
    workspace: &WorkspaceRecord,
    id: &str,
    operation: &str,
    value: impl Serialize,
) -> Result<Box<dyn AiEventStream>, AppError> {
    kernel::ensure_kernel().await.map_err(as_ai)?;
    let eval = document::eval(
        r#"
        const [workspace, id, operation, value] = await dioxus.recv();
        let active = true;
        let unsubscribe;
        const ended = Promise.withResolvers();
        const stopped = dioxus.recv().catch(() => {});
        globalThis.SyntaxisBrowserKernel.aiStream(workspace, id, operation, value, event => {
          if (active) dioxus.send({ event });
          if (event === null) ended.resolve();
        }).then(remove => {
          if (active) unsubscribe = remove;
          else remove();
        }).catch(error => {
          const kind = typeof error?.code === "string" ? error.code : error?.name;
          if (active) dioxus.send({ error: error?.message ?? String(error), kind: kind ?? null });
          ended.resolve();
        });
        try { await Promise.race([stopped, ended.promise]); }
        finally { active = false; unsubscribe?.(); }
    "#,
    );
    eval.send((GuestWorkspace::from(workspace), id, operation, value))
        .map_err(error)?;
    Ok(Box::new(GuestStream(eval)))
}

#[async_trait(?Send)]
impl AiConversationPort for GuestAi {
    fn supports_compaction(&self) -> bool {
        true
    }

    async fn list(
        &self,
        workspace: &WorkspaceRecord,
    ) -> Result<Vec<AiConversationSummary>, AppError> {
        call(workspace, "list", None, ()).await
    }

    async fn search(
        &self,
        workspace: &WorkspaceRecord,
        query: &str,
    ) -> Result<Vec<AiConversationMatch>, AppError> {
        call(workspace, "search", None, query).await
    }

    async fn create(&self, workspace: &WorkspaceRecord) -> Result<AiConversation, AppError> {
        call(workspace, "create", None, ()).await
    }

    async fn open(
        &self,
        workspace: &WorkspaceRecord,
        id: &str,
    ) -> Result<AiConversation, AppError> {
        call(workspace, "open", Some(id), ()).await
    }

    async fn watch(
        &self,
        workspace: &WorkspaceRecord,
        id: &str,
    ) -> Result<Box<dyn AiEventStream>, AppError> {
        stream(workspace, id, "watch", ()).await
    }

    async fn send(
        &self,
        workspace: &WorkspaceRecord,
        id: &str,
        prompt: AiPrompt,
    ) -> Result<Box<dyn AiEventStream>, AppError> {
        stream(workspace, id, "prompt", prompt).await
    }

    async fn deliver(
        &self,
        workspace: &WorkspaceRecord,
        id: &str,
        prompt: AiPrompt,
    ) -> Result<(), AppError> {
        call(workspace, "deliver", Some(id), prompt).await
    }

    async fn respond_to_extension(
        &self,
        workspace: &WorkspaceRecord,
        id: &str,
        request_id: &str,
        value: Option<String>,
        confirmed: Option<bool>,
        cancelled: bool,
    ) -> Result<(), AppError> {
        call(
            workspace,
            "extension",
            Some(id),
            serde_json::json!({
                "id": request_id, "value": value, "confirmed": confirmed, "cancelled": cancelled,
            }),
        )
        .await
    }

    async fn fork_at(
        &self,
        workspace: &WorkspaceRecord,
        id: &str,
        entry_id: &str,
    ) -> Result<AiConversation, AppError> {
        call(workspace, "fork", Some(id), entry_id).await
    }

    async fn compact(
        &self,
        workspace: &WorkspaceRecord,
        id: &str,
        instructions: Option<String>,
    ) -> Result<Box<dyn AiEventStream>, AppError> {
        stream(workspace, id, "compact", instructions).await
    }

    async fn cancel(&self, workspace: &WorkspaceRecord, id: &str) -> Result<(), AppError> {
        call(workspace, "cancel", Some(id), ()).await
    }

    async fn clone_conversation(
        &self,
        workspace: &WorkspaceRecord,
        id: &str,
    ) -> Result<AiConversation, AppError> {
        call(workspace, "clone", Some(id), ()).await
    }

    async fn export_conversation(
        &self,
        workspace: &WorkspaceRecord,
        id: &str,
    ) -> Result<(), AppError> {
        let html: String = call(workspace, "export", Some(id), ()).await?;
        let mut eval = document::eval(
            r#"
            const [name, html] = await dioxus.recv();
            const url = URL.createObjectURL(new Blob([html], {type: "text/html"}));
            const link = document.createElement("a");
            link.download = name;
            link.href = url;
            link.style.display = "none";
            document.body.appendChild(link);
            link.click();
            link.remove();
            // Safari can start the download after its confirmation prompt.
            setTimeout(() => URL.revokeObjectURL(url), 60_000);
            await dioxus.send(null);
        "#,
        );
        eval.send((format!("pi-{id}.html"), html)).map_err(error)?;
        eval.recv::<()>().await.map_err(error)
    }

    async fn rename(
        &self,
        workspace: &WorkspaceRecord,
        id: &str,
        title: &str,
    ) -> Result<(), AppError> {
        call(workspace, "rename", Some(id), title).await
    }

    async fn delete(&self, workspace: &WorkspaceRecord, id: &str) -> Result<(), AppError> {
        call(workspace, "delete", Some(id), ()).await
    }
}

#[async_trait(?Send)]
impl AiModelPort for GuestAi {
    async fn refresh_models(
        &self,
        workspace: &WorkspaceRecord,
        id: &str,
    ) -> Result<Vec<AiModel>, AppError> {
        call(
            workspace,
            "refresh_models",
            (!id.is_empty()).then_some(id),
            (),
        )
        .await
    }

    async fn list_models(
        &self,
        workspace: &WorkspaceRecord,
        id: &str,
    ) -> Result<Vec<AiModel>, AppError> {
        call(workspace, "models", (!id.is_empty()).then_some(id), ()).await
    }

    async fn select_model(
        &self,
        workspace: &WorkspaceRecord,
        id: &str,
        model: &str,
    ) -> Result<(), AppError> {
        call(workspace, "model", Some(id), model).await
    }

    async fn select_thinking_level(
        &self,
        workspace: &WorkspaceRecord,
        id: &str,
        level: AiThinkingLevel,
    ) -> Result<(), AppError> {
        call(workspace, "thinking", Some(id), level).await
    }
}
