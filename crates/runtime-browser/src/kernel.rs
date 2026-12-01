//! Browser-local Linux processes and filesystem change delivery.
use std::cell::Cell;

use dioxus::{dioxus_core::spawn_forever, prelude::document};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use syntaxis_app_contracts::{
    AppError, AppErrorCode, ChangeOrigin, ErrorSource, RetryAdvice, WorkspaceEventBus,
};
use syntaxis_workspace::{ChangeKind, RelativePath, WorkspaceChange, WorkspaceId};

use crate::bridge::{BrowserBridge, ensure_bridge};

thread_local! {
    static WATCHING: Cell<bool> = const { Cell::new(false) };
}

#[derive(Deserialize)]
struct Response<T> {
    value: Option<T>,
    error: Option<String>,
}

pub(super) fn error(problem: impl std::fmt::Display) -> AppError {
    AppError::new(
        AppErrorCode::Internal,
        problem.to_string(),
        RetryAdvice::AfterUserAction,
        ErrorSource::Terminal,
    )
}

pub(super) fn cancel() {
    let _ = document::eval("globalThis.SyntaxisBrowserKernel?.cancel();");
}

pub(super) async fn request<T: DeserializeOwned>(
    method: &str,
    args: impl Serialize,
) -> Result<T, AppError> {
    ensure_bridge(BrowserBridge::Kernel).await.map_err(error)?;
    let mut eval = document::eval(
        r#"
        const [method, args] = await dioxus.recv();
        try {
            const value = await globalThis.SyntaxisBrowserKernel[method](...args);
            await dioxus.send({ value: value ?? null });
        } catch (error) { await dioxus.send({ error: error?.message ?? String(error) }); }
    "#,
    );
    eval.send((method, args)).map_err(error)?;
    let response = eval.recv::<Response<T>>().await.map_err(error)?;
    if let Some(problem) = response.error {
        return Err(error(problem));
    }
    // Unit-returning JavaScript methods serialize as null.
    response.value.map_or_else(
        || serde_json::from_value(serde_json::Value::Null).map_err(error),
        Ok,
    )
}

#[derive(Deserialize)]
struct ChangeBatch {
    #[serde(rename = "workspaceId")]
    workspace_id: WorkspaceId,
    changes: Vec<GuestChange>,
}

#[derive(Deserialize)]
struct GuestChange {
    path: String,
    kind: String,
}

pub(super) fn watch(events: WorkspaceEventBus) {
    if WATCHING.with(|watching| watching.replace(true)) {
        return;
    }
    spawn_forever(async move {
        let mut listener = document::eval(
            r#"
            const listener = event => dioxus.send(event.detail);
            window.addEventListener("syntaxis-unkernel-changes", listener);
            await dioxus.recv();
            window.removeEventListener("syntaxis-unkernel-changes", listener);
        "#,
        );
        while let Ok(batch) = listener.recv::<ChangeBatch>().await {
            let changes = batch
                .changes
                .into_iter()
                .filter_map(|change| {
                    let path = RelativePath::try_from(change.path).ok()?;
                    let kind = match change.kind.as_str() {
                        "added" => ChangeKind::Created,
                        "deleted" => ChangeKind::Removed,
                        "modified" => ChangeKind::Modified,
                        _ => return None,
                    };
                    Some(WorkspaceChange {
                        workspace_id: batch.workspace_id.clone(),
                        path,
                        kind,
                    })
                })
                .collect::<Vec<_>>();
            if !changes.is_empty() {
                let _ = events.publish_changes(
                    batch.workspace_id,
                    None,
                    ChangeOrigin::Terminal,
                    changes,
                );
            }
        }
        WATCHING.with(|watching| watching.set(false));
    });
}
