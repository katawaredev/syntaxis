use async_trait::async_trait;
use dioxus::prelude::document;
use syntaxis_app_contracts::{AppError, AppErrorCode, ErrorSource, RetryAdvice};
use syntaxis_module_ai::{AiClientEvent, AiClientEventStream, AiClientPort};

pub(super) struct BrowserAiClient;

struct BrowserAiClientEventStream {
    events: dioxus::document::Eval,
}

impl Drop for BrowserAiClientEventStream {
    fn drop(&mut self) {
        let _ = self.events.send(true);
    }
}

#[async_trait(?Send)]
impl AiClientEventStream for BrowserAiClientEventStream {
    async fn receive(&mut self) -> Result<Option<AiClientEvent>, AppError> {
        match self.events.recv::<AiClientEvent>().await {
            Ok(event) => Ok(Some(event)),
            Err(_) => Ok(None),
        }
    }
}

#[async_trait(?Send)]
impl AiClientPort for BrowserAiClient {
    async fn listen(&self, composer_id: &str) -> Result<Box<dyn AiClientEventStream>, AppError> {
        let events = ai_client_listener();
        events.send(composer_id).map_err(|error| {
            ai_error(
                AppErrorCode::Internal,
                format!("Could not start AI client events: {error}"),
            )
        })?;
        Ok(Box::new(BrowserAiClientEventStream { events }))
    }

    async fn load_state(&self, key: &str) -> Result<Option<String>, AppError> {
        load_client_state(key).await
    }

    async fn save_state(&self, key: &str, value: Option<&str>) -> Result<(), AppError> {
        save_client_state(key, value).await
    }

    async fn copy_text(&self, value: &str) -> Result<(), AppError> {
        copy_client_text(value).await
    }

    async fn focus(&self, element_id: &str) -> Result<(), AppError> {
        call_ai_client("focusComposer", element_id).await
    }

    async fn toggle_speech(&self, composer_id: &str) -> Result<(), AppError> {
        call_ai_client("toggleSpeech", composer_id).await
    }

    async fn toggle_read_aloud(&self, message_id: &str) -> Result<(), AppError> {
        call_ai_client("toggleReadAloud", message_id).await
    }
}

fn ai_client_listener() -> dioxus::document::Eval {
    document::eval(
        r#"
        const id = await dioxus.recv();
        const forward = event => {
          const detail = event.detail ?? {};
          // Speech/paste events identify the composer; read-aloud events identify a message.
          if (event.type === "syntaxis-ai-read-aloud" || !detail.id || detail.id === id) {
            dioxus.send(detail);
          }
        };
        window.addEventListener("syntaxis-ai-paste", forward);
        window.addEventListener("syntaxis-ai-speech", forward);
        window.addEventListener("syntaxis-ai-read-aloud", forward);
        dioxus.send({
          kind: "availability",
          available: "speechSynthesis" in window && "SpeechSynthesisUtterance" in window,
        });
        await dioxus.recv();
        window.removeEventListener("syntaxis-ai-paste", forward);
        window.removeEventListener("syntaxis-ai-speech", forward);
        window.removeEventListener("syntaxis-ai-read-aloud", forward);
        "#,
    )
}

async fn load_client_state(key: &str) -> Result<Option<String>, AppError> {
    let mut eval = document::eval(
        r#"
        const key = await dioxus.recv();
        try { await dioxus.send(localStorage.getItem(key)); }
        catch { await dioxus.send(null); }
        "#,
    );
    eval.send(key).map_err(|error| {
        ai_error(
            AppErrorCode::Internal,
            format!("Could not read AI client state: {error}"),
        )
    })?;
    eval.recv::<Option<String>>().await.map_err(|error| {
        ai_error(
            AppErrorCode::Internal,
            format!("Could not read AI client state: {error}"),
        )
    })
}

async fn save_client_state(key: &str, value: Option<&str>) -> Result<(), AppError> {
    let mut eval = document::eval(
        r#"
        const key = await dioxus.recv();
        const value = await dioxus.recv();
        try {
          if (value === null) localStorage.removeItem(key);
          else localStorage.setItem(key, value);
          await dioxus.send(null);
        } catch (error) {
          await dioxus.send(error?.message ?? String(error));
        }
        "#,
    );
    eval.send(key)
        .and_then(|()| eval.send(value.map(str::to_owned)))
        .map_err(|error| {
            ai_error(
                AppErrorCode::Internal,
                format!("Could not save AI client state: {error}"),
            )
        })?;
    match eval.recv::<Option<String>>().await {
        Ok(None) => Ok(()),
        Ok(Some(message)) => Err(ai_error(AppErrorCode::Internal, message)),
        Err(error) => Err(ai_error(
            AppErrorCode::Internal,
            format!("Could not save AI client state: {error}"),
        )),
    }
}

async fn copy_client_text(value: &str) -> Result<(), AppError> {
    let mut eval = document::eval(
        r#"
        const value = await dioxus.recv();
        // Safari rejects writeText once the click's user activation has expired.
        const legacyCopy = () => {
          const input = document.createElement("textarea");
          input.value = value;
          input.readOnly = true;
          input.style.position = "fixed";
          input.style.opacity = "0";
          document.body.appendChild(input);
          try {
            input.select();
            input.setSelectionRange(0, value.length);
            if (!document.execCommand("copy")) throw new Error("The browser rejected the copy command.");
          } finally {
            input.remove();
          }
        };
        try {
          if (navigator.clipboard?.writeText) {
            try {
              await navigator.clipboard.writeText(value);
            } catch {
              legacyCopy();
            }
          } else {
            legacyCopy();
          }
          await dioxus.send(null);
        } catch (error) {
          await dioxus.send(error?.message ?? String(error));
        }
        "#,
    );
    eval.send(value).map_err(|error| {
        ai_error(
            AppErrorCode::Internal,
            format!("Could not copy the AI message: {error}"),
        )
    })?;
    match eval.recv::<Option<String>>().await {
        Ok(None) => Ok(()),
        Ok(Some(message)) => Err(ai_error(AppErrorCode::Internal, message)),
        Err(error) => Err(ai_error(
            AppErrorCode::Internal,
            format!("Could not copy the AI message: {error}"),
        )),
    }
}

async fn call_ai_client(method: &str, id: &str) -> Result<(), AppError> {
    let mut eval = document::eval(
        r#"
        const method = await dioxus.recv();
        const id = await dioxus.recv();
        try {
          const action = globalThis.SyntaxisAiChat?.[method];
          if (typeof action !== "function") throw new Error("AI client controls are unavailable.");
          action(id);
          await dioxus.send(null);
        } catch (error) {
          await dioxus.send(error?.message ?? String(error));
        }
        "#,
    );
    eval.send(method)
        .and_then(|()| eval.send(id))
        .map_err(|error| {
            ai_error(
                AppErrorCode::Internal,
                format!("Could not use the AI client control: {error}"),
            )
        })?;
    match eval.recv::<Option<String>>().await {
        Ok(None) => Ok(()),
        Ok(Some(message)) => Err(ai_error(AppErrorCode::Internal, message)),
        Err(error) => Err(ai_error(
            AppErrorCode::Internal,
            format!("Could not use the AI client control: {error}"),
        )),
    }
}

fn ai_error(code: AppErrorCode, message: impl Into<String>) -> AppError {
    let retry = match code {
        AppErrorCode::Offline | AppErrorCode::RateLimited | AppErrorCode::Internal => {
            RetryAdvice::Backoff
        }
        AppErrorCode::PermissionDenied => RetryAdvice::AfterUserAction,
        _ => RetryAdvice::Never,
    };
    AppError::new(code, message, retry, ErrorSource::Ai)
}
