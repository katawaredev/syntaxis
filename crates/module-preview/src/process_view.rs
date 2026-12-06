#![allow(
    clippy::clone_on_ref_ptr,
    clippy::needless_pass_by_value,
    reason = "Preview ports use cross-runtime PortHandle values and async UI callbacks"
)]

use crate::{
    PreviewCandidate, PreviewConfig, PreviewLease, PreviewLifecycle, PreviewPorts, PreviewShare,
    PreviewTarget,
    toolbar::{PRIMARY_ACTION_CLASS, PreviewActionLabel, PreviewPortField, PreviewSettingsAction},
};
use dioxus::{dioxus_core::spawn_forever, prelude::*};
use dioxus_primitives::dropdown_menu::DropdownMenuItem;
use syntaxis_module_files::FilesPorts;
use syntaxis_ui::prelude::{AppIcon, Button, ButtonKind, ComboButton, Icon, Toast, Tone};
use syntaxis_workspace::WorkspaceRecord;
#[derive(Clone, Copy)]
struct PreviewConnectionState {
    lease: Signal<Option<PreviewLease>>,
    share: Signal<Option<PreviewShare>>,
    toast: Signal<Option<(String, Tone)>>,
    connecting: Signal<bool>,
    attempt: Signal<u64>,
    failure: Signal<Option<String>>,
    reload_key: Signal<u64>,
}
enum PreviewConnection {
    Open(PreviewTarget),
    Reload(PreviewLease),
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum PreviewAction {
    Connect,
    Start,
    Stop,
}
#[component]
pub(crate) fn PreviewLoading() -> Element {
    rsx! {
        div {
            class: "flex size-full items-center justify-center gap-2 bg-card text-sm text-muted-foreground",
            role: "status",
            span {
                class: "size-5 animate-spin rounded-full border-2 border-border border-t-primary",
                aria_hidden: "true",
            }
            "Loading workspace preview…"
        }
    }
}
#[component]
pub(crate) fn ProcessPreviewView(workspace: WorkspaceRecord) -> Element {
    let ports = use_context::<PreviewPorts>();
    let guest = ports.guest_loopback();
    let clipboard = use_context::<FilesPorts>();
    let preview = ports
        .preview()
        .cloned()
        .expect("PreviewView requires a preview port");
    let preview_config = ports
        .config()
        .cloned()
        .expect("Process preview requires a configuration port");
    let process = ports
        .process()
        .cloned()
        .expect("Process preview requires a process port");
    let can_share = ports.share().is_some();
    let config_workspace = workspace.clone();
    let config_preview = preview_config.clone();
    let config = use_resource(move || {
        let workspace = config_workspace.clone();
        let preview = config_preview.clone();
        async move { preview.load(&workspace).await }
    });
    let candidates_workspace = workspace.clone();
    let candidates_preview = preview.clone();
    let mut candidates = use_resource(move || {
        let workspace = candidates_workspace.clone();
        let preview = candidates_preview.clone();
        async move { preview.candidates(&workspace).await }
    });
    let commands_workspace = workspace.clone();
    let commands_process = process.clone();
    let commands = use_resource(move || {
        let workspace = commands_workspace.clone();
        let process = commands_process.clone();
        async move { process.commands(&workspace).await }
    });
    let process_workspace = workspace.clone();
    let status_process = process.clone();
    let process_status = use_resource(move || {
        let workspace = process_workspace.clone();
        let process = status_process.clone();
        async move { process.status(&workspace).await }
    });
    let session_workspace = workspace.clone();
    let session_preview = preview.clone();
    let session = use_resource(move || {
        let workspace = session_workspace.clone();
        let preview = session_preview.clone();
        async move { preview.resume(&workspace).await }
    });
    let mut config_applied = use_signal(|| false);
    let mut session_applied = use_signal(|| false);
    let mut auto_connect_applied = use_signal(|| false);
    let mut process_status_applied = use_signal(|| false);
    let mut detection_requested = use_signal(|| false);
    let mut configured_target = use_signal(|| None::<PreviewTarget>);
    let mut url_target = use_signal(|| false);
    let mut port = use_signal(String::new);
    let mut url = use_signal(|| "http://".to_owned());
    let mut lease = use_signal(|| None::<PreviewLease>);
    let mut share = use_signal(|| None::<PreviewShare>);
    let mut sharing = use_signal(|| false);
    let mut combo_open = use_signal(|| false);
    let mut settings_open = use_signal(|| false);
    let mut start_command = use_signal(String::new);
    let mut stop_command = use_signal(String::new);
    let mut process_running = use_signal(|| false);
    let mut process_busy = use_signal(|| false);
    let mut toast = use_signal(|| None::<(String, Tone)>);
    let mut connecting = use_signal(|| false);
    let mut connection_attempt = use_signal(|| 0_u64);
    let mut connection_failure = use_signal(|| None::<String>);
    let mut frame_loading = use_signal(|| false);
    let mut reload_key = use_signal(|| 0_u64);
    let connection_state = PreviewConnectionState {
        lease,
        share,
        toast,
        connecting,
        attempt: connection_attempt,
        failure: connection_failure,
        reload_key,
    };
    let drop_preview = preview.clone();
    let drop_workspace = workspace.clone();
    use_drop(move || {
        if guest && let Some(active) = lease.peek().clone() {
            spawn_forever(async move {
                let _ = drop_preview.close(&drop_workspace, active).await;
            });
        }
    });
    let detected = candidates().and_then(Result::ok).unwrap_or_default();
    let detected_commands = commands().and_then(Result::ok).unwrap_or_default();
    let (suggested_start_command, suggested_stop_command) =
        suggest_preview_commands(&detected_commands);
    let detected_target = single_candidate_target(&detected);
    let config_loading = config.state() == UseResourceState::Pending;
    let candidates_loading = candidates.state() == UseResourceState::Pending;
    let process_status_loading = process_status.state() == UseResourceState::Pending;
    let restoring = session.state() == UseResourceState::Pending;
    let initializing = config_loading || process_status_loading || restoring;
    let controls_busy = connecting() || sharing() || initializing;
    let access_busy = connecting() || sharing();
    let target_missing = if url_target() {
        url().trim().is_empty()
    } else {
        port().trim().is_empty()
    };
    let primary_action = default_preview_action(process_running(), &start_command());
    let connecting_blocks_action = connecting() && !(guest && process_running());
    let controls_disabled = initializing
        || connecting_blocks_action
        || process_busy()
        || (primary_action == PreviewAction::Connect && target_missing);
    let start_disabled = initializing
        || sharing()
        || connecting_blocks_action
        || process_busy()
        || (!process_running() && start_command().trim().is_empty());
    let (primary_label, primary_title, primary_icon) = if initializing {
        ("Preparing…", "Preparing preview controls", AppIcon::Refresh)
    } else if connecting_blocks_action {
        ("Connecting…", "Connecting to preview", AppIcon::Refresh)
    } else if process_busy() {
        (
            "Working…",
            "Preview command is changing state",
            AppIcon::Refresh,
        )
    } else {
        match primary_action {
            PreviewAction::Connect => ("Connect", "Connect to the preview target", AppIcon::Eye),
            PreviewAction::Start => (
                "Start",
                "Start the configured preview command",
                AppIcon::Play,
            ),
            PreviewAction::Stop => ("Stop", "Stop the preview command", AppIcon::Stop),
        }
    };
    use_effect(move || {
        let active_lease = lease().map(|lease| lease.id);
        let _ = reload_key();
        frame_loading.set(active_lease.is_some());
    });
    use_effect(move || {
        if config_applied() {
            return;
        }
        let Some(result) = config() else {
            return;
        };
        config_applied.set(true);
        match result {
            Ok(config) => {
                start_command.set(config.start_command.clone());
                stop_command.set(config.stop_command.clone());
                let target = config
                    .target
                    .or_else(|| config.port.map(|port| PreviewTarget::Loopback { port }));
                configured_target.set(target.clone());
                match target {
                    Some(PreviewTarget::Loopback {
                        port: configured_port,
                    }) => port.set(configured_port.to_string()),
                    Some(PreviewTarget::Url {
                        url: configured_url,
                    }) => {
                        url_target.set(true);
                        url.set(configured_url);
                    }
                    None => port.set("5173".into()),
                }
            }
            Err(problem) => {
                port.set("5173".into());
                set_preview_error(toast, problem.to_string());
            }
        }
    });
    use_effect(move || {
        if !detection_requested() {
            return;
        }
        let Some(result) = candidates() else {
            return;
        };
        detection_requested.set(false);
        match result {
            Ok(available) if available.is_empty() => {
                set_preview_error(toast, "No running preview server was detected.");
            }
            Ok(available) => {
                if let Some(candidate) = available.first() {
                    url_target.set(false);
                    port.set(candidate.port.to_string());
                    toast.set(Some((
                        format!("Detected {} on port {}", candidate.process, candidate.port),
                        Tone::Success,
                    )));
                }
            }
            Err(problem) => set_preview_error(toast, problem.to_string()),
        }
    });
    use_effect(move || {
        if process_status_applied() {
            return;
        }
        let Some(result) = process_status() else {
            return;
        };
        process_status_applied.set(true);
        match result {
            Ok(status) => process_running.set(status.running),
            Err(problem) => set_preview_error(toast, problem.to_string()),
        }
    });
    use_effect(move || {
        if session_applied() {
            return;
        }
        let Some(result) = session() else {
            return;
        };
        session_applied.set(true);
        match result {
            Ok(Some(restored)) => {
                lease.set(Some(restored.lease));
                share.set(restored.share);
                *reload_key.write() += 1;
            }
            Ok(None) => {}
            Err(problem) => set_preview_error(toast, problem.to_string()),
        }
    });
    let monitor_workspace = workspace.clone();
    let monitor_process = process.clone();
    use_resource(move || {
        let monitoring = guest && process_running() && !process_busy();
        let workspace = monitor_workspace.clone();
        let process = monitor_process.clone();
        async move {
            if !monitoring {
                return;
            }
            loop {
                dioxus_sdk_time::sleep(std::time::Duration::from_secs(2)).await;
                if let Ok(status) = process.status(&workspace).await
                    && !status.running
                {
                    process_running.set(false);
                    break;
                }
            }
        }
    });
    let connect_workspace = workspace.clone();
    let connect_preview = preview.clone();
    let connect = move || {
        if restoring || connecting() || process_busy() {
            return;
        }
        let target = match selected_preview_target(url_target(), &port(), &url()) {
            Ok(target) => target,
            Err(message) => {
                set_preview_error(toast, message);
                return;
            }
        };
        connect_preview_target(
            connect_workspace.clone(),
            connect_preview.clone(),
            PreviewConnection::Open(target),
            connection_state,
        );
    };
    let reload_workspace = workspace.clone();
    let reload_preview = preview.clone();
    let reload = move || {
        if !connecting()
            && !process_busy()
            && let Some(active) = lease()
        {
            connect_preview_target(
                reload_workspace.clone(),
                reload_preview.clone(),
                PreviewConnection::Reload(active),
                connection_state,
            );
        }
    };
    let auto_workspace = workspace.clone();
    let auto_preview = preview.clone();
    use_effect(move || {
        if guest
            || auto_connect_applied()
            || !config_applied()
            || !session_applied()
            || restoring
            || lease().is_some()
            || connecting()
        {
            return;
        }
        let target = configured_target().or_else(|| detected_target.clone());
        if target.is_none() && candidates.state() == UseResourceState::Pending {
            return;
        }
        let Some(target) = target else {
            return;
        };
        auto_connect_applied.set(true);
        apply_preview_target(&target, url_target, port, url);
        connect_preview_target(
            auto_workspace.clone(),
            auto_preview.clone(),
            PreviewConnection::Open(target),
            connection_state,
        );
    });
    let share_workspace = workspace.clone();
    let share_port = ports.share().cloned();
    let mut enable_sharing = move || {
        let Some(active_lease) = lease() else {
            return;
        };
        sharing.set(true);
        toast.set(None);
        let workspace = share_workspace.clone();
        let share_port = share_port.clone();
        spawn(async move {
            let Some(share_port) = share_port else {
                set_preview_error(toast, "Sharing is unavailable in this runtime.");
                sharing.set(false);
                return;
            };
            match share_port.create(&workspace, &active_lease).await {
                Ok(created) => share.set(Some(created)),
                Err(problem) => set_preview_error(toast, problem.to_string()),
            }
            sharing.set(false);
        });
    };
    let revoke_workspace = workspace.clone();
    let revoke_port = ports.share().cloned();
    let mut revoke_sharing = move || {
        let Some(active_lease) = lease() else {
            return;
        };
        sharing.set(true);
        toast.set(None);
        let workspace = revoke_workspace.clone();
        let revoke_port = revoke_port.clone();
        spawn(async move {
            let Some(revoke_port) = revoke_port else {
                set_preview_error(toast, "Sharing is unavailable in this runtime.");
                sharing.set(false);
                return;
            };
            match revoke_port.revoke(&workspace, &active_lease).await {
                Ok(()) => share.set(None),
                Err(problem) => set_preview_error(toast, problem.to_string()),
            }
            sharing.set(false);
        });
    };
    let manage_workspace = workspace.clone();
    let manage_process = process.clone();
    let manage_preview = preview.clone();
    let toggle_process = move || {
        if process_busy() {
            return;
        }
        if !process_running() && start_command().trim().is_empty() {
            settings_open.set(true);
            set_preview_error(toast, "Enter a start command for this preview.");
            return;
        }
        let stopping = process_running();
        let guest_target = if guest && !stopping {
            match selected_preview_target(false, &port(), "") {
                Ok(target) => Some(target),
                Err(message) => {
                    settings_open.set(true);
                    set_preview_error(toast, message);
                    return;
                }
            }
        } else {
            None
        };
        process_busy.set(true);
        if guest && stopping && connecting() {
            *connection_attempt.write() += 1;
            connecting.set(false);
        }
        toast.set(None);
        connection_failure.set(None);
        let workspace = manage_workspace.clone();
        let process = manage_process.clone();
        let preview = manage_preview.clone();
        let start = start_command().trim().to_owned();
        let stop = stop_command().trim().to_owned();
        spawn(async move {
            let status_workspace = workspace.clone();
            let result = if stopping {
                process.stop(&workspace, &stop).await
            } else {
                process.start(&workspace, &start, &stop).await
            };
            match result {
                Ok(status) => {
                    process_running.set(status.running);
                    if let Some(target) = guest_target {
                        connect_preview_target(
                            workspace.clone(),
                            preview.clone(),
                            PreviewConnection::Open(target),
                            connection_state,
                        );
                    } else if status.running {
                        toast.set(Some(("Preview command started".into(), Tone::Success)));
                        dioxus_sdk_time::sleep(std::time::Duration::from_millis(700)).await;
                        if let Ok(status) = process.status(&status_workspace).await
                            && !status.running
                        {
                            process_running.set(false);
                            set_preview_error(
                                toast,
                                "The preview command exited before a server became available.",
                            );
                        }
                        candidates.restart();
                    } else if stopping {
                        let active = lease.write().take();
                        if guest && let Some(active) = active {
                            let _ = preview.close(&workspace, active).await;
                        }
                        share.set(None);
                        toast.set(Some(("Preview command stopped".into(), Tone::Success)));
                    } else {
                        set_preview_error(
                            toast,
                            "The preview command exited before a server became available.",
                        );
                    }
                }
                Err(problem) => {
                    if stopping {
                        let still_running = guest
                            && process
                                .status(&workspace)
                                .await
                                .is_ok_and(|status| status.running);
                        process_running.set(still_running);
                        if !still_running {
                            let active = lease.write().take();
                            if guest && let Some(active) = active {
                                let _ = preview.close(&workspace, active).await;
                            }
                            share.set(None);
                        }
                    }
                    set_preview_error(toast, problem.to_string());
                }
            }
            process_busy.set(false);
        });
    };
    let save_settings_workspace = workspace.clone();
    let save_settings_preview = preview_config;
    let persist_settings = move || {
        if process_busy() {
            return;
        }
        let target = match selected_preview_target(url_target(), &port(), &url()) {
            Ok(target) => target,
            Err(message) => {
                set_preview_error(toast, message);
                return;
            }
        };
        process_busy.set(true);
        toast.set(None);
        let workspace = save_settings_workspace.clone();
        let preview = save_settings_preview.clone();
        let start = start_command().trim().to_owned();
        let stop = stop_command().trim().to_owned();
        let saved_target = target.clone();
        spawn(async move {
            let config = PreviewConfig {
                target: Some(target),
                port: None,
                start_command: start,
                stop_command: stop,
            };
            match preview.save(&workspace, config).await {
                Ok(()) => {
                    configured_target.set(Some(saved_target));
                    connection_failure.set(None);
                    settings_open.set(false);
                    toast.set(Some(("Preview settings saved".into(), Tone::Success)));
                }
                Err(problem) => set_preview_error(toast, problem.to_string()),
            }
            process_busy.set(false);
        });
    };
    rsx! {
        section { class: "flex size-full min-h-0 flex-col bg-card",
            aria_label: if guest { "Linux server preview" } else { "Application preview controls" },
            crate::toolbar::PreviewToolbar {
                subtitle: if url_target() { url() } else { format!("Port {}", port()) },
                crate::toolbar::PreviewSettings {
                    open: settings_open(),
                    on_open_change: move |next| settings_open.set(next),
                    description: if guest {
                        "Bind the server to 127.0.0.1 in the Linux guest and enter its port."
                    } else {
                        "Configure how the preview starts and where it connects."
                    },
                    hint: "Stop terminates the started process first, then runs the optional stop command.",
                    fields: rsx! {
                        label { class: "min-w-0 text-[10px] font-semibold text-muted-foreground",
                            "Start command"
                            input {
                                class: "mt-1 h-9 w-full rounded-md border border-input bg-background px-2.5 font-mono text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/35",
                                r#type: "text",
                                list: "preview-start-commands",
                                placeholder: suggested_start_command.as_deref().unwrap_or("npm run dev"),
                                value: start_command,
                                disabled: process_busy() || process_running(),
                                oninput: move |
                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        event | start_command.set(event.value()),
                            }
                        }
                        datalist { id: "preview-start-commands",
                            for command in &detected_commands {
                                option {
                                    value: command.command.clone(),
                                    label: command.label.clone(),
                                }
                            }
                        }
                        label { class: "min-w-0 text-[10px] font-semibold text-muted-foreground",
                            "Stop command (optional)"
                            input {
                                class: "mt-1 h-9 w-full rounded-md border border-input bg-background px-2.5 font-mono text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/35",
                                r#type: "text",
                                list: "preview-stop-commands",
                                placeholder: suggested_stop_command.as_deref().unwrap_or("docker compose down"),
                                value: stop_command,
                                disabled: process_busy(),
                                oninput: move | event | stop_command
                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        .set(event.value()),
                            }
                        }
                        datalist { id: "preview-stop-commands",
                            for command in &detected_commands {
                                option {
                                    value: command.command.clone(),
                                    label: command
                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    .label.clone(),
                                }
                            }
                        }
                        div { class: if guest { "grid" } else { "grid grid-cols-[6.5rem_minmax(0,1fr)] gap-2" },
                            if !guest {
                                label { class: "text-[10px] font-semibold text-muted-foreground",
                                    "Target"
                                    select {
                                        class: "mt-1 h-9 w-full rounded-md border border-input bg-background px-2 text-xs font-semibold text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/35",
                                        "aria-label": "Preview target type",
                                        value: if url_target() { "url" } else { "port" },
                                        disabled: controls_busy,
                                        onchange: move |event| url_target.set(event.value() == "url"),
                                        option { value: "port", "Port" }
                                        option { value: "url", "URL" }
                                    }
                                }
                            }
                            if url_target() {
                                label { class: "min-w-0 text-[10px] font-semibold text-muted-foreground",
                                    "URL"
                                    input {
                                        class: "mt-1 h-9 w-full rounded-md border border-input bg-background px-2.5 text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/35",
                                        r#type: "url",
                                        placeholder: "http://service:3000",
                                        value: url,
                                        disabled: controls_busy,
                                        oninput: move |event| url.set(event.value()),
                                    }
                                }
                            } else {
                                PreviewPortField {
                                    id: guest.then(|| "guest-preview-port".to_owned()),
                                    value: port(),
                                    disabled: controls_busy,
                                    suggestions: (!guest).then(|| "preview-detected-ports".to_owned()),
                                    oninput: move |event: FormEvent| port.set(event.value()),
                                }
                            }
                        }
                        datalist { id: "preview-detected-ports",
                            for candidate in &detected {
                                option {
                                    value: candidate.port.to_string(),
                                    label: candidate.process.clone(),
                                }
                            }
                        }
                        if !guest && !url_target() {
                            button {
                                class: "inline-flex h-8 items-center justify-center gap-1.5 rounded-md border border-border bg-secondary px-2 text-[11px] font-medium text-secondary-foreground hover:bg-accent disabled:cursor-wait disabled:opacity-50",
                                r#type: "button",
                                disabled: candidates_loading || detection_requested(),
                                onclick: move |_| {
                                    candidates.restart();
                                    detection_requested.set(true);
                                },
                                span { class: if candidates_loading || detection_requested() { "animate-spin" } else { "" },
                                    Icon { icon: AppIcon::Refresh, size: 13 }
                                }
                                if candidates_loading || detection_requested() {
                                    "Detecting…"
                                } else {
                                    "Detect preview server"
                                }
                            }
                        }
                    },
                    primary_action: rsx! {
                        PreviewSettingsAction {
                            label: if process_busy() { "Saving…" } else { "Save settings" },
                            disabled: process_busy() || target_missing,
                            on_click: {
                                let mut persist_settings = persist_settings.clone();
                                move |()| persist_settings()
                            },
                        }
                    },
                    extra_actions: lease().map(|active_lease| rsx! {
                        div { class: "mt-3 grid gap-1 border-t border-border pt-2",
                            button {
                                class: "flex h-8 items-center gap-2 rounded-md px-2 text-left text-xs text-muted-foreground hover:bg-accent hover:text-foreground",
                                r#type: "button",
                                disabled: connecting(),
                                onclick: {
                                    let reload = reload.clone();
                                    move |_| reload()
                                },
                                Icon { icon: AppIcon::Refresh, size: 14 }
                                "Reload preview"
                            }
                            if !guest {
                                a {
                                    class: "flex h-8 items-center gap-2 rounded-md px-2 text-left text-xs text-muted-foreground hover:bg-accent hover:text-foreground",
                                    href: active_lease.url.clone(),
                                    target: "_blank",
                                    rel: "noopener noreferrer",
                                    Icon { icon: AppIcon::ExternalLink, size: 14 }
                                    "Open in new tab"
                                }
                            }
                            if can_share && share().is_none() {
                                button {
                                    class: "flex h-8 items-center gap-2 rounded-md px-2 text-left text-xs text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50",
                                    r#type: "button",
                                    disabled: access_busy,
                                    onclick: move |_| enable_sharing(),
                                    Icon { icon: AppIcon::Share, size: 14 }
                                    if sharing() {
                                        "Sharing…"
                                    } else {
                                        "Share preview"
                                    }
                                }
                            }
                        }
                    }),
                }
                ComboButton {
                    label: primary_label,
                    title: primary_title,
                    icon: primary_icon,
                    danger: primary_action ==
                                                                                                                                                                                                                                                                                                                    PreviewAction::Stop && ! process_busy(),
                    disabled: controls_disabled,
                    open: combo_open(),
                    menu_label: "Preview actions",
                    menu_class: "w-48",
                    on_click: {
                        let connect = connect.clone();
                        let mut toggle_process = toggle_process.clone();
                        move |()| match primary_action {
                            PreviewAction::Connect => connect(),
                            PreviewAction::Start | PreviewAction::Stop => toggle_process(),
                        }
                    },
                    on_open_change: move |next| combo_open.set(next),
                    DropdownMenuItem::<&'static str> {
                        class: if primary_action == PreviewAction::Connect { PRIMARY_ACTION_CLASS } else { "" },
                        value: "connect",
                        index: 0_usize,
                        disabled: controls_busy || process_busy() || target_missing,
                        on_select: {
                            let connect = connect.clone();
                            move |_| {
                                combo_open.set(false);
                                connect();
                            }
                        },
                        PreviewActionLabel { icon: AppIcon::Eye, label: "Connect" }
                    }
                    DropdownMenuItem::<String> {
                        class: if primary_action == PreviewAction::Connect { "" } else { PRIMARY_ACTION_CLASS },
                        value: if process_running() { String::from("stop") } else { String::from("start") },
                        index: 1_usize,
                        disabled: start_disabled,
                        on_select: {
                            let mut toggle_process = toggle_process.clone();
                            move |_| {
                                combo_open.set(false);
                                toggle_process();
                            }
                        },
                        PreviewActionLabel {
                            icon: if process_running() { AppIcon::Stop } else { AppIcon::Play },
                            label: if process_running() { "Stop" } else { "Start" },
                        }
                    }
                    if guest && lease.read().is_some() {
                        DropdownMenuItem::<&'static str> {
                            value: "reload",
                            index: 2_usize,
                            disabled: controls_busy || process_busy(),
                            on_select: move |_| {
                                combo_open.set(false);
                                reload();
                            },
                            PreviewActionLabel { icon: AppIcon::Refresh, label: "Reload preview" }
                        }
                    }
                }
            }
            if let Some(active_share) = share() {
                div { class: "flex min-h-10 flex-wrap items-center gap-2 border-b border-amber-500/25 bg-amber-500/8 px-3 py-1.5 text-xs",
                    span { class: "font-semibold text-foreground", "Shared preview" }
                    span { class: "text-muted-foreground",
                        "Anyone with the link can view it until you stop sharing or the preview server stops."
                    }
                    button {
                        class: "ml-auto inline-flex h-7 items-center gap-1.5 rounded-md border border-border bg-background px-2 text-[11px] font-semibold text-foreground hover:bg-accent",
                        r#type: "button",
                        disabled: access_busy,
                        onclick: {
                            let url = active_share.url.clone();
                            let files = clipboard.clone();
                            move |_| copy_preview_link(url.clone(), files.clone(), toast)
                        },
                        Icon { icon: AppIcon::Copy, size: 13 }
                        "Copy link"
                    }
                    button {
                        class: "inline-flex h-7 items-center justify-center rounded-md px-2 text-[11px] font-semibold text-destructive hover:bg-destructive/10",
                        r#type: "button",
                        disabled: access_busy,
                        onclick: move |_| revoke_sharing(),
                        if sharing() {
                            "Revoking…"
                        } else {
                            "Revoke"
                        }
                    }
                }
            }
            div { class: "relative min-h-0 flex-1 bg-background",
                if initializing {
                    div {
                        class: "flex size-full flex-col items-center justify-center gap-3 p-7 text-center text-sm text-muted-foreground",
                        role: "status",
                        span {
                            class: "size-5 animate-spin rounded-full border-2 border-border border-t-primary",
                            aria_hidden: "true",
                        }
                        if config_loading {
                            "Loading preview settings…"
                        } else if process_status_loading {
                            "Checking preview command…"
                        } else {
                            "Restoring active preview…"
                        }
                    }
                } else if connecting() && lease.read().is_none() {
                    div {
                        class: "flex size-full flex-col items-center justify-center gap-3 p-7 text-center text-sm text-muted-foreground",
                        role: "status",
                        span {
                            class: "size-5 animate-spin rounded-full border-2 border-border border-t-primary",
                            aria_hidden: "true",
                        }
                        if guest && process_running() {
                            "Waiting for the preview server…"
                        } else {
                            "Connecting to preview…"
                        }
                    }
                } else if let Some(active_lease) = lease() {
                    iframe {
                        key: "{reload_key}",
                        class: "size-full border-0 bg-white",
                        src: active_lease.url,
                        title: if guest { "Linux application preview" } else { "Application preview" },
                        "data-guest-preview": guest.then(|| active_lease.id.clone()),
                        "sandbox": if guest { "allow-scripts allow-same-origin allow-forms" } else { "allow-downloads allow-forms allow-modals allow-pointer-lock allow-popups allow-same-origin allow-scripts" },
                        allow: (!guest).then_some("clipboard-read; clipboard-write; fullscreen"),
                        referrerpolicy: "no-referrer",
                        onload: move |_| frame_loading.set(false),
                    }
                    if frame_loading() {
                        div {
                            class: "pointer-events-none absolute inset-0 flex items-center justify-center gap-2 bg-background text-sm text-muted-foreground",
                            role: "status",
                            span {
                                class: "size-5 animate-spin rounded-full border-2 border-border border-t-primary",
                                aria_hidden: "true",
                            }
                            "Loading preview page…"
                        }
                    }
                } else if let Some(message) = connection_failure() {
                    div { class: "grid size-full min-h-0 place-items-center overflow-y-auto p-5",
                        div { class: "grid w-full max-w-lg gap-3 rounded-xl border border-border bg-card p-4",
                            h2 { class: "text-sm font-semibold", "Couldn’t connect to preview" }
                            if process_running() {
                                p { class: "text-xs text-muted-foreground", "The start command is still running." }
                            }
                            div { class: "max-h-52 overflow-y-auto whitespace-pre-wrap break-words text-xs text-muted-foreground", role: "alert", "{message}" }
                            div { class: "flex flex-wrap gap-2",
                                Button {
                                    label: "Settings",
                                    kind: ButtonKind::Secondary,
                                    onclick: move |_| settings_open.set(true),
                                }
                                Button {
                                    label: "Retry connection",
                                    kind: ButtonKind::Secondary,
                                    onclick: move |_| connect(),
                                }
                            }
                        }
                    }
                } else {
                    div { class: "flex size-full flex-col items-center justify-center p-7 text-center",
                        div { class: "mb-3.5 grid size-13.5 place-items-center rounded-2xl border border-border bg-card text-muted-foreground",
                            if candidates_loading {
                                span {
                                    class: "size-5 animate-spin rounded-full border-2 border-border border-t-primary",
                                    aria_hidden: "true",
                                }
                            } else {
                                Icon { icon: AppIcon::Eye, size: 24 }
                            }
                        }
                        if candidates_loading {
                            h2 { class: "text-lg font-semibold text-foreground",
                                "Looking for preview servers…"
                            }
                            p { class: "mt-2 max-w-md leading-relaxed text-muted-foreground",
                                "Checking running workspace processes for a web server. You can still enter a port or URL above."
                            }
                        } else {
                            h2 { class: "text-lg font-semibold text-foreground",
                                "Connect a web preview"
                            }
                            p { class: "mt-2 max-w-md leading-relaxed text-muted-foreground",
                                "Configure the target and optional commands in Settings, then use the action button to start or connect."
                            }
                            p { class: "mt-2 text-xs text-muted-foreground",
                                if guest {
                                    "The port belongs to this workspace’s Linux guest."
                                } else {
                                    "The port remains private; browser traffic passes through an authenticated gateway."
                                }
                            }
                        }
                    }
                }
            }
            if let Some((message, tone)) = toast() {
                Toast {
                    message,
                    tone,
                    on_close: move |()| toast.set(None),
                }
            }
        }
    }
}
fn selected_preview_target(
    url_target: bool,
    port: &str,
    url: &str,
) -> Result<PreviewTarget, String> {
    if url_target {
        let url = url.trim();
        if url.is_empty() {
            Err("Enter an HTTP or HTTPS target URL.".into())
        } else {
            Ok(PreviewTarget::Url { url: url.into() })
        }
    } else {
        let port = port
            .trim()
            .parse::<u16>()
            .ok()
            .filter(|port| *port != 0)
            .ok_or_else(|| "Enter a port between 1 and 65535.".to_owned())?;
        Ok(PreviewTarget::Loopback { port })
    }
}
fn default_preview_action(process_running: bool, start_command: &str) -> PreviewAction {
    if process_running {
        PreviewAction::Stop
    } else if start_command.trim().is_empty() {
        PreviewAction::Connect
    } else {
        PreviewAction::Start
    }
}
fn single_candidate_target(candidates: &[PreviewCandidate]) -> Option<PreviewTarget> {
    (candidates.len() == 1).then(|| PreviewTarget::Loopback {
        port: candidates[0].port,
    })
}
fn suggest_preview_commands(
    commands: &[syntaxis_terminal::RunCommand],
) -> (Option<String>, Option<String>) {
    let start = commands
        .iter()
        .filter_map(|command| {
            let value = format!("{} {}", command.label, command.command).to_ascii_lowercase();
            let excluded = [" test", "check", "lint", "build", "format"]
                .iter()
                .any(|term| value.contains(term));
            let score = if excluded {
                0
            } else if value.contains("dx serve") || value.contains("runserver") {
                100
            } else if value.contains(" dev") || value.contains("serve") {
                80
            } else if value.contains(" start") || value.contains(" preview") {
                60
            } else if value.contains("docker compose up") || value.contains(" web") {
                40
            } else {
                0
            };
            (score > 0).then_some((score, command.command.clone()))
        })
        .max_by_key(|(score, _)| *score)
        .map(|(_, command)| command);
    let stop = commands
        .iter()
        .filter_map(|command| {
            let value = format!("{} {}", command.label, command.command).to_ascii_lowercase();
            let score = if value.contains("docker compose down") {
                100
            } else if value.contains(" stop") || value.ends_with("stop") {
                60
            } else if value.contains(" down") || value.ends_with("down") {
                40
            } else {
                0
            };
            (score > 0).then_some((score, command.command.clone()))
        })
        .max_by_key(|(score, _)| *score)
        .map(|(_, command)| command);
    (start, stop)
}
fn apply_preview_target(
    target: &PreviewTarget,
    mut url_target: Signal<bool>,
    mut port: Signal<String>,
    mut url: Signal<String>,
) {
    match target {
        PreviewTarget::Loopback {
            port: selected_port,
        } => {
            url_target.set(false);
            port.set(selected_port.to_string());
        }
        PreviewTarget::Url { url: selected_url } => {
            url_target.set(true);
            url.set(selected_url.clone());
        }
    }
}
fn connect_preview_target(
    workspace: WorkspaceRecord,
    preview: syntaxis_app_contracts::PortHandle<dyn crate::PreviewPort>,
    request: PreviewConnection,
    mut state: PreviewConnectionState,
) {
    let attempt = *state.attempt.peek();
    let showing_preview = state.lease.peek().is_some();
    state.connecting.set(true);
    state.failure.set(None);
    state.toast.set(None);
    spawn_forever(async move {
        let reloading = matches!(&request, PreviewConnection::Reload(_));
        let result = match request {
            PreviewConnection::Open(target) => preview.open(&workspace, target).await,
            PreviewConnection::Reload(active) => preview.refresh(&workspace, &active).await,
        };
        if !state
            .attempt
            .try_peek()
            .is_ok_and(|current| *current == attempt)
        {
            if let Ok(created) = result
                && created.lifecycle == PreviewLifecycle::Ephemeral
            {
                let _ = preview.close(&workspace, created).await;
            }
            return;
        }
        let retired = match result {
            Ok(created) => {
                let retired = match state.lease.try_write() {
                    Ok(mut slot) => {
                        let previous = slot.replace(created);
                        previous.filter(|old| {
                            !reloading && old.lifecycle == PreviewLifecycle::Ephemeral
                        })
                    }
                    Err(_) if created.lifecycle == PreviewLifecycle::Ephemeral => Some(created),
                    Err(_) => None,
                };
                if !reloading && let Ok(mut share) = state.share.try_write() {
                    *share = None;
                }
                if let Ok(mut key) = state.reload_key.try_write() {
                    *key += 1;
                }
                retired
            }
            Err(problem) => {
                if !showing_preview && let Ok(mut failure) = state.failure.try_write() {
                    *failure = Some(problem.message);
                } else if let Ok(mut toast) = state.toast.try_write() {
                    *toast = Some((problem.to_string(), Tone::Destructive));
                }
                None
            }
        };
        if let Ok(mut connecting) = state.connecting.try_write() {
            *connecting = false;
        }
        if let Some(retired) = retired {
            let _ = preview.close(&workspace, retired).await;
        }
    });
}
fn set_preview_error(mut toast: Signal<Option<(String, Tone)>>, message: impl Into<String>) {
    toast.set(Some((message.into(), Tone::Destructive)));
}
fn copy_preview_link(value: String, files: FilesPorts, mut toast: Signal<Option<(String, Tone)>>) {
    let clipboard = files.clipboard().cloned();
    spawn(async move {
        let Some(clipboard) = clipboard else {
            set_preview_error(toast, "Clipboard access is unavailable.");
            return;
        };
        match clipboard.copy_text(&value).await {
            Ok(()) => toast.set(Some(("Share link copied".into(), Tone::Success))),
            Err(error) => set_preview_error(toast, format!("Could not copy link: {error}")),
        }
    });
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn selected_targets_validate_ports_and_trim_urls() {
        assert_eq!(
            selected_preview_target(false, " 5173 ", "").unwrap(),
            PreviewTarget::Loopback { port: 5_173 },
        );
        assert_eq!(
            selected_preview_target(true, "", " https://app.example.test ").unwrap(),
            PreviewTarget::Url {
                url: "https://app.example.test".into(),
            },
        );
        selected_preview_target(false, "0", "").unwrap_err();
        selected_preview_target(false, "65536", "").unwrap_err();
        selected_preview_target(true, "", " ").unwrap_err();
    }
    #[test]
    fn default_action_follows_preview_configuration_and_process_state() {
        assert_eq!(default_preview_action(false, ""), PreviewAction::Connect);
        assert_eq!(
            default_preview_action(false, "npm run dev"),
            PreviewAction::Start
        );
        assert_eq!(default_preview_action(true, ""), PreviewAction::Stop);
    }
    #[test]
    fn preview_command_suggestions_prefer_servers_and_optional_cleanup() {
        let commands = vec![
            syntaxis_terminal::RunCommand {
                id: "test".into(),
                label: "cargo · test".into(),
                command: "cargo test".into(),
                custom: false,
            },
            syntaxis_terminal::RunCommand {
                id: "dev".into(),
                label: "npm · dev".into(),
                command: "npm run dev".into(),
                custom: false,
            },
            syntaxis_terminal::RunCommand {
                id: "down".into(),
                label: "compose · down".into(),
                command: "docker compose down".into(),
                custom: false,
            },
        ];
        assert_eq!(
            suggest_preview_commands(&commands),
            (
                Some("npm run dev".into()),
                Some("docker compose down".into())
            ),
        );
    }
}
