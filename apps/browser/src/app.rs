use dioxus::prelude::*;
use syntaxis_app_shell::{AppHead, SyntaxisApp, use_app_services};

const TAILWIND_CSS: Asset = asset!("/assets/tailwind.css");

#[component]
pub fn App() -> Element {
    use_app_services(syntaxis_runtime_browser::services);
    let dev_wisp_port = if cfg!(debug_assertions) {
        option_env!("SYNTAXIS_DEV_WISP_PORT")
    } else {
        None
    };
    rsx! {
        if let Some(port) = dev_wisp_port {
            document::Meta { name: "syntaxis-dev-wisp-port", content: port }
        }
        AppHead { stylesheet: TAILWIND_CSS }
        SyntaxisApp {}
    }
}
