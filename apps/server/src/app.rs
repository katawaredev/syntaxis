use dioxus::prelude::*;
use syntaxis_app_shell::{AppHead, AuthAction, SyntaxisApp, use_app_services};

const TAILWIND_CSS: Asset = asset!("/assets/tailwind.css");
const WEBSOCKET_COMPAT_SCRIPT: Asset = asset!("/assets/websocket-compat.js");

#[component]
pub fn App() -> Element {
    use_app_services(|| {
        syntaxis_runtime_remote::services().with_auth_action(AuthAction {
            label: "Sign out".into(),
            endpoint: "/auth/logout".into(),
        })
    });
    rsx! {
        document::Script { src: WEBSOCKET_COMPAT_SCRIPT }
        AppHead { stylesheet: TAILWIND_CSS }
        SyntaxisApp {}
    }
}
