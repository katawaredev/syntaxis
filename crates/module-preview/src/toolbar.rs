use dioxus::prelude::*;
use syntaxis_ui::prelude::{AppIcon, Icon, InteractivePopover};

pub(super) const PRIMARY_ACTION_CLASS: &str = "!bg-accent !text-foreground";

#[component]
pub(super) fn PreviewToolbar(subtitle: String, children: Element) -> Element {
    rsx! {
        header { class: "flex min-h-12 flex-nowrap items-center gap-2 border-b border-border bg-background px-3 py-2",
            div { class: "flex min-w-0 flex-1 items-center gap-2",
                span { class: "grid size-7 shrink-0 place-items-center rounded-md bg-primary/10 text-primary",
                    Icon { icon: AppIcon::Eye, size: 14 }
                }
                span { class: "min-w-0",
                    strong { class: "block truncate text-xs font-semibold", "Preview" }
                    small { class: "block truncate text-[9px] text-muted-foreground", "{subtitle}" }
                }
            }
            {children}
        }
    }
}

#[component]
pub(super) fn PreviewSettings(
    open: bool,
    on_open_change: EventHandler<bool>,
    description: String,
    hint: String,
    fields: Element,
    primary_action: Element,
    #[props(default)] extra_actions: Option<Element>,
) -> Element {
    rsx! {
        InteractivePopover {
            id: "preview-settings",
            label: "Preview settings",
            open,
            on_open_change,
            trigger_class: if open { "touch-target inline-flex h-7 items-center justify-center gap-1.5 rounded-md bg-accent px-2 text-[11px] font-medium text-foreground max-[520px]:gap-0 max-[520px]:px-0" } else { "touch-target inline-flex h-7 items-center justify-center gap-1.5 rounded-md px-2 text-[11px] font-medium text-muted-foreground hover:bg-accent hover:text-foreground max-[520px]:gap-0 max-[520px]:px-0" },
            content_class: "absolute top-[calc(100%+6px)] right-0 z-80 max-h-[calc(var(--app-height,100dvh)-4rem)] w-[min(390px,calc(100vw-1rem))] overflow-y-auto rounded-xl border border-border bg-popover p-3 shadow-2xl",
            trigger: rsx! {
                Icon { icon: AppIcon::Settings, size: 14 }
                span { class: "max-[520px]:hidden", "Settings" }
            },
            div { class: "mb-3",
                strong { class: "block text-xs font-semibold", "Preview settings" }
                p { class: "mt-1 text-[10px] leading-relaxed text-muted-foreground", "{description}" }
            }
            div { class: "grid gap-3",
                {fields}
                p { class: "text-[9px] leading-relaxed text-muted-foreground", "{hint}" }
                {primary_action}
            }
            {extra_actions}
        }
    }
}

#[component]
pub(super) fn PreviewPortField(
    value: String,
    disabled: bool,
    #[props(default)] id: Option<String>,
    #[props(default)] suggestions: Option<String>,
    oninput: EventHandler<FormEvent>,
) -> Element {
    rsx! {
        label { class: "min-w-0 text-[10px] font-semibold text-muted-foreground",
            "Port"
            input {
                id,
                class: "mt-1 h-9 w-full rounded-md border border-input bg-background px-2.5 text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/35",
                r#type: "number",
                list: suggestions,
                min: "1",
                max: "65535",
                inputmode: "numeric",
                value,
                disabled,
                oninput: move |event| oninput.call(event),
            }
        }
    }
}

#[component]
pub(super) fn PreviewActionLabel(icon: AppIcon, label: String) -> Element {
    rsx! {
        span { class: "flex items-center gap-2",
            Icon { icon, size: 14 }
            "{label}"
        }
    }
}

#[component]
pub(super) fn PreviewSettingsAction(
    label: String,
    disabled: bool,
    on_click: EventHandler<()>,
) -> Element {
    rsx! {
        button {
            class: "inline-flex h-9 items-center justify-center rounded-md bg-primary px-3 text-xs font-semibold text-primary-foreground hover:bg-primary/90 disabled:cursor-wait disabled:opacity-60",
            r#type: "button",
            disabled,
            onclick: move |_| on_click.call(()),
            "{label}"
        }
    }
}
