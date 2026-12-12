//! Client-side adapters used by both products. Execution and storage stay with
//! the runtime that owns the workspace.
#[cfg(target_arch = "wasm32")]
mod beforeunload;
mod files;
mod renderer;

#[cfg(target_arch = "wasm32")]
pub use beforeunload::BrowserFilesBeforeUnload;
pub use files::{BrowserClipboard, ClientImagePreview};
pub use renderer::DioxusTerminalRenderer;
