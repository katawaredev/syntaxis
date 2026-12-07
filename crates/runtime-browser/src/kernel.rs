//! Browser-local Linux processes and filesystem change delivery.
use std::cell::{Cell, RefCell};

use dioxus::{dioxus_core::spawn_forever, prelude::document};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::future::Future;
use syntaxis_app_contracts::{
    AppError, AppErrorCode, ChangeOrigin, ErrorSource, RetryAdvice, WorkspaceEventBus,
};
use syntaxis_workspace::{ChangeKind, RelativePath, WorkspaceChange, WorkspaceId};
use wasm_bindgen::{JsCast, JsValue, closure::Closure, prelude::wasm_bindgen};
use wasm_bindgen_futures::{JsFuture, future_to_promise};
use web_sys::FileSystemDirectoryHandle;

use crate::bridge::{BrowserBridge, ensure_bridge};

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(catch, js_namespace = SyntaxisBrowserKernel, js_name = removeWorkspaceData)]
    fn remove_workspace_data(
        root: &FileSystemDirectoryHandle,
        workspace_id: &str,
        files_first: bool,
        remove: &js_sys::Function,
    ) -> Result<js_sys::Promise, JsValue>;
}

thread_local! {
    static WATCHING: Cell<bool> = const { Cell::new(false) };
    static EVENTS: RefCell<Option<WorkspaceEventBus>> = const { RefCell::new(None) };
}

/// Publishes guest file changes through `events` once any guest operation runs.
/// AI and preview processes edit the workspace too, not only terminals.
pub(super) fn register_events(events: WorkspaceEventBus) {
    EVENTS.with_borrow_mut(|registered| *registered = Some(events));
}

/// Loads the Linux bridge and starts delivering its workspace changes.
pub(super) async fn ensure_kernel() -> Result<(), AppError> {
    ensure_bridge(BrowserBridge::Kernel).await.map_err(error)?;
    if let Some(events) = EVENTS.with_borrow(Clone::clone) {
        watch(events);
    }
    Ok(())
}

#[derive(Deserialize)]
struct Response<T> {
    value: Option<T>,
    error: Option<String>,
    #[serde(default)]
    kind: Option<String>,
}

/// Builds an error from a JavaScript error's name or errno code, so callers can
/// tell a cancellation, a lost connection, or full storage from a defect.
pub(super) fn classify(message: String, kind: Option<&str>, source: ErrorSource) -> AppError {
    let (code, retry) = match kind {
        Some("AbortError") => (AppErrorCode::Cancelled, RetryAdvice::Never),
        Some("TimeoutError" | "NetworkError" | "ECONNREFUSED" | "ECONNRESET" | "ETIMEDOUT") => {
            (AppErrorCode::Offline, RetryAdvice::Backoff)
        }
        Some("NotAllowedError" | "SecurityError" | "EACCES" | "EPERM") => {
            (AppErrorCode::PermissionDenied, RetryAdvice::AfterUserAction)
        }
        Some("NotFoundError" | "ENOENT") => (AppErrorCode::NotFound, RetryAdvice::Never),
        Some("QuotaExceededError" | "ENOSPC") => {
            (AppErrorCode::TooLarge, RetryAdvice::AfterUserAction)
        }
        _ => (AppErrorCode::Internal, RetryAdvice::AfterUserAction),
    };
    AppError::new(code, message, retry, source)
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

pub(super) async fn with_workspace_cleanup(
    root: &FileSystemDirectoryHandle,
    workspace_id: &str,
    files_first: bool,
    remove: impl Future<Output = Result<(), AppError>> + 'static,
) -> Result<(), AppError> {
    ensure_bridge(BrowserBridge::Kernel).await.map_err(error)?;
    let remove = Closure::once_assert_unwind_safe(move || {
        future_to_promise(async move {
            remove
                .await
                .map_err(|problem| js_sys::Error::new(&problem.message))?;
            Ok(JsValue::UNDEFINED)
        })
    });
    let cleanup_error = |value: JsValue| {
        let message: String = value.dyn_ref::<js_sys::Error>().map_or_else(
            || "Could not delete browser project data.".into(),
            |problem| problem.message().into(),
        );
        error(message)
    };
    let cleanup = remove_workspace_data(
        root,
        workspace_id,
        files_first,
        remove.as_ref().unchecked_ref(),
    )
    .map_err(cleanup_error)?;
    JsFuture::from(cleanup)
        .await
        .map(|_| ())
        .map_err(cleanup_error)
}

pub(super) async fn request<T: DeserializeOwned>(
    method: &str,
    args: impl Serialize,
) -> Result<T, AppError> {
    ensure_kernel().await?;
    let mut eval = document::eval(
        r#"
        const [method, args] = await dioxus.recv();
        try {
            const value = await globalThis.SyntaxisBrowserKernel[method](...args);
            await dioxus.send({ value: value ?? null });
        } catch (error) {
            // DOMException.code is a legacy number; errno codes are strings.
            const kind = typeof error?.code === "string" ? error.code : error?.name;
            await dioxus.send({ error: error?.message ?? String(error), kind: kind ?? null });
        }
    "#,
    );
    eval.send((method, args)).map_err(error)?;
    let response = eval.recv::<Response<T>>().await.map_err(error)?;
    if let Some(problem) = response.error {
        return Err(classify(
            problem,
            response.kind.as_deref(),
            ErrorSource::Terminal,
        ));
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
