use dioxus::prelude::*;
use syntaxis_ui::prelude::{AppIcon, ControlSize, DialogActions, DialogForm, IconButton, Modal};

use crate::TerminalPorts;

#[component]
pub(super) fn TerminalNetworkControl() -> Element {
    let mut open = use_signal(|| false);
    rsx! {
        IconButton {
            label: "Terminal network settings",
            icon: AppIcon::Settings,
            size: ControlSize::Small,
            onclick: move |_| open.set(true),
        }
        if open() {
            TerminalNetworkDialog { on_close: move |()| open.set(false) }
        }
    }
}

#[allow(
    clippy::clone_on_ref_ptr,
    reason = "PortHandle is Rc on WASM and Arc on native targets"
)]
#[component]
fn TerminalNetworkDialog(on_close: EventHandler<()>) -> Element {
    let ports = use_context::<TerminalPorts>();
    let Some(port) = ports.network().cloned() else {
        return rsx! {};
    };
    let load_port = port.clone();
    let settings = use_resource(move || {
        let port = load_port.clone();
        async move { port.load().await }
    });
    let mut draft = use_signal(|| None::<String>);
    let mut busy = use_signal(|| false);
    let mut error = use_signal(|| None::<String>);
    let mut saved = use_signal(|| false);
    let result = settings();
    let initial = result.as_ref().and_then(|result| result.as_ref().ok());
    let relay =
        draft().unwrap_or_else(|| initial.map_or_else(String::new, |value| value.relay.clone()));
    let demo_available = initial.is_some_and(|value| value.demo.is_some());
    let relay_help = if demo_available {
        "Leave blank to use this site's demo relay. It may take a minute to wake up."
    } else {
        "Leave blank to turn off guest networking."
    };
    let problem = error().or_else(|| match result.as_ref() {
        Some(Err(error)) if draft().is_none() => Some(error.message.clone()),
        _ => None,
    });
    let relay_to_save = relay.clone();
    let invalid = problem.is_some();

    rsx! {
        Modal {
            title: "Terminal network settings",
            description: "Choose a Wisp relay for the Linux terminal. This setting is saved in this browser.",
            on_close,
            DialogForm {
                form {
                    class: "grid gap-2.25",
                    onsubmit: move |event| {
                        event.prevent_default();
                        if busy() {
                            return;
                        }
                        let port = port.clone();
                        let relay = relay_to_save.clone();
                        busy.set(true);
                        error.set(None);
                        saved.set(false);
                        spawn(async move {
                            match port.save(&relay).await {
                                Ok(value) => { draft.set(Some(value)); saved.set(true); }
                                Err(problem) => error.set(Some(problem.message)),
                            }
                            busy.set(false);
                        });
                    },
                    label { r#for: "terminal-wisp-relay", class: "text-xs font-medium", "Wisp relay URL" }
                    input {
                        id: "terminal-wisp-relay",
                        name: "relay",
                        r#type: "url",
                        class: "h-10 w-full rounded-md border border-input bg-background px-3 text-sm focus-visible:outline-2 focus-visible:outline-ring",
                        placeholder: "wss://your-relay.example/wisp/",
                        autocomplete: "off",
                        autocapitalize: "none",
                        spellcheck: "false",
                        maxlength: 2048,
                        aria_describedby: "terminal-wisp-help terminal-wisp-result",
                        aria_invalid: invalid,
                        value: "{relay}",
                        disabled: busy() || result.is_none(),
                        oninput: move |event| {
                            draft.set(Some(event.value()));
                            error.set(None);
                            saved.set(false);
                        },
                    }
                    p { id: "terminal-wisp-help", class: "text-xs text-muted-foreground",
                        "{relay_help} Changes take effect after you reload the page."
                    }
                    if demo_available && !relay.is_empty() {
                        button {
                            r#type: "button",
                            class: "justify-self-start rounded-sm text-xs font-medium text-primary underline focus-visible:outline-2 focus-visible:outline-ring",
                            disabled: busy(),
                            onclick: move |_| {
                                draft.set(Some(String::new()));
                                error.set(None);
                                saved.set(false);
                            },
                            "Use demo relay"
                        }
                    }
                    div { id: "terminal-wisp-result", role: "status", class: "text-xs",
                        if let Some(message) = problem {
                            p { class: "text-destructive", "{message}" }
                        } else if saved() {
                            p { class: "text-success", "Saved. Reload the page to apply." }
                        }
                    }
                    DialogActions {
                        button {
                            r#type: "button",
                            class: "rounded-md px-3 py-2 text-sm hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring",
                            onclick: move |_| on_close.call(()),
                            "Close"
                        }
                        button {
                            r#type: "submit",
                            class: "rounded-md bg-primary px-3 py-2 text-sm font-semibold text-primary-foreground hover:bg-primary/90 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
                            disabled: busy() || result.is_none(),
                            if busy() { "Saving…" } else { "Save relay" }
                        }
                    }
                }
            }
        }
    }
}
