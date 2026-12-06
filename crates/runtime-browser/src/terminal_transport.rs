use std::time::Duration;

use async_trait::async_trait;
use dioxus::prelude::document;
use futures::lock::Mutex;
use syntaxis_app_contracts::AppError;
use syntaxis_module_terminal::{TerminalSocket, TerminalTransportPort};
use syntaxis_terminal::{ClientMessage, ServerMessage};
use syntaxis_workspace::WorkspaceRecord;

use crate::{BrowserTerminalAdapter, kernel};

struct KernelSocket {
    id: String,
    events: Mutex<dioxus::document::Eval>,
}

#[async_trait(?Send)]
impl TerminalTransportPort for BrowserTerminalAdapter {
    fn connect_timeout(&self) -> Duration {
        // A cold connection loads the Linux assets and boots the guest.
        Duration::from_secs(120)
    }

    fn ready_label(&self) -> &'static str {
        "Local Linux terminal"
    }

    async fn connect(
        &self,
        workspace: &WorkspaceRecord,
    ) -> Result<Box<dyn TerminalSocket>, AppError> {
        kernel::watch(self.events.clone());
        let id: String = kernel::request(
            "connect",
            (
                &workspace.id.0,
                crate::guest_ai::GuestWorkspace::from(workspace),
            ),
        )
        .await?;
        let events = document::eval(
            r#"
            const id = await dioxus.recv();
            try {
                while (true) await dioxus.send(await globalThis.SyntaxisBrowserKernel.receive(id));
            } catch (_) { /* disconnect closes this stream */ }
        "#,
        );
        events.send(&id).map_err(kernel::error)?;
        Ok(Box::new(KernelSocket {
            id,
            events: Mutex::new(events),
        }))
    }
}

#[async_trait(?Send)]
impl TerminalSocket for KernelSocket {
    async fn send(&self, message: ClientMessage) -> Result<(), AppError> {
        message
            .validate()
            .map_err(|problem| kernel::error(problem.message))?;
        kernel::request::<serde_json::Value>("send", (&self.id, message)).await?;
        Ok(())
    }

    async fn receive(&self) -> Result<ServerMessage, AppError> {
        self.events
            .lock()
            .await
            .recv::<ServerMessage>()
            .await
            .map_err(kernel::error)
    }
}

impl Drop for KernelSocket {
    fn drop(&mut self) {
        let close = document::eval(
            r#"
            globalThis.SyntaxisBrowserKernel?.disconnect(await dioxus.recv());
        "#,
        );
        let _ = close.send(&self.id);
    }
}
