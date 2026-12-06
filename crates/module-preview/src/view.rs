use dioxus::prelude::*;
use syntaxis_workspace::WorkspaceRecord;

use crate::{PreviewPorts, process_view::ProcessPreviewView};

#[component]
pub fn PreviewView(workspace: WorkspaceRecord) -> Element {
    let ports = use_context::<PreviewPorts>();
    if ports.process().is_some() {
        return rsx! { ProcessPreviewView { workspace } };
    }
    rsx! {
        div { class: "grid size-full place-items-center p-8 text-center text-sm text-muted-foreground",
            "This deployment needs an isolated preview origin to connect to a Linux server."
        }
    }
}
