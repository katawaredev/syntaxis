use async_trait::async_trait;
use dioxus::prelude::document;
use futures::lock::Mutex;
use syntaxis_app_contracts::AppError;
use syntaxis_app_shell::{NotificationPort, NotificationSocket};
use syntaxis_notifications::{NotificationClientMessage, NotificationServerMessage};

use crate::{
    bridge::{BrowserBridge, ensure_bridge},
    kernel,
};

pub(super) struct BrowserNotifications;

struct BrowserNotificationSocket(Mutex<document::Eval>);

#[async_trait(?Send)]
impl NotificationPort for BrowserNotifications {
    async fn connect(&self) -> Result<Box<dyn NotificationSocket>, AppError> {
        ensure_bridge(BrowserBridge::Kernel)
            .await
            .map_err(kernel::error)?;
        let events = document::eval(
            r#"
            const remove = globalThis.SyntaxisBrowserKernel.subscribeNotifications(message => dioxus.send(message));
            try { await dioxus.recv(); } finally { remove(); }
        "#,
        );
        Ok(Box::new(BrowserNotificationSocket(Mutex::new(events))))
    }
}

impl Drop for BrowserNotificationSocket {
    fn drop(&mut self) {
        let _ = self.0.get_mut().send(true);
    }
}

#[async_trait(?Send)]
impl NotificationSocket for BrowserNotificationSocket {
    async fn send(&self, message: NotificationClientMessage) -> Result<(), AppError> {
        if let NotificationClientMessage::Clear {
            workspace_id,
            target,
        } = message
        {
            kernel::request("clearNotification", (workspace_id, target)).await
        } else {
            Ok(())
        }
    }

    async fn receive(&self) -> Result<NotificationServerMessage, AppError> {
        self.0.lock().await.recv().await.map_err(kernel::error)
    }
}
