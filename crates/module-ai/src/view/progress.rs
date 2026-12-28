use dioxus::prelude::*;

use crate::{AiActivity, AiConversation, AiMessageStatus, AiRole, AiTurnState};

pub(super) fn tool_label(name: &str) -> &str {
    match name {
        "bash" | "shell" => "Running command",
        "read" => "Reading file",
        "edit" | "apply_patch" => "Editing files",
        "write" => "Writing file",
        "ls" | "list" => "Listing files",
        "grep" | "find" | "search" => "Searching files",
        other => other,
    }
}

fn working_label(chat: &AiConversation) -> &str {
    if chat.extension_request.is_some() {
        return "Waiting for your input";
    }
    if let Some(AiActivity::Tool { name, .. }) = chat.activity.iter().rev().find(|item| {
        matches!(
            item,
            AiActivity::Tool {
                status: AiMessageStatus::Running | AiMessageStatus::Streaming,
                ..
            }
        )
    }) {
        return tool_label(name);
    }
    if let Some(last) = chat.messages.last()
        && last.role == AiRole::Assistant
        && last.status == AiMessageStatus::Streaming
    {
        return if last.content.is_empty() {
            "Thinking"
        } else {
            "Writing response"
        };
    }
    if chat.status_message.starts_with("Retrying") || chat.status_message.contains("compacting") {
        return &chat.status_message;
    }
    "Working"
}

fn outcome(chat: &AiConversation) -> (&'static str, bool) {
    match chat.turn_state {
        AiTurnState::Disconnected => ("Connection lost · task status unknown", false),
        AiTurnState::Failed => ("Response failed", false),
        AiTurnState::Interrupted => ("Response interrupted", true),
        AiTurnState::Working => ("Checking status", false),
        AiTurnState::Idle | AiTurnState::Completed => {
            let last = chat.messages.last();
            if last.is_some_and(|message| message.status == AiMessageStatus::Failed) {
                return ("Response failed", false);
            }
            if last.is_some_and(|message| message.status == AiMessageStatus::Stopped) {
                return ("Response interrupted", true);
            }
            let answered = last.is_some_and(|message| {
                message.role == AiRole::Assistant
                    && !message.content.trim().is_empty()
                    && chat.item_order.last().is_none_or(|id| id == &message.id)
            });
            if answered {
                ("Response complete", false)
            } else if chat.messages.is_empty() && chat.activity.is_empty() {
                ("", false)
            } else {
                ("No final reply", true)
            }
        }
    }
}

#[component]
pub(super) fn TurnProgress(
    conversation: Signal<AiConversation>,
    pending: bool,
    can_continue: bool,
    on_continue: EventHandler<()>,
    on_reconnect: EventHandler<()>,
) -> Element {
    let chat = conversation.read();
    let (label, resume) = if pending {
        (working_label(&chat), false)
    } else {
        outcome(&chat)
    };
    if label.is_empty() {
        return rsx! {};
    }
    rsx! {
        div { class: "mx-auto flex min-h-9 w-full max-w-3xl shrink-0 items-center gap-2 px-3 text-xs text-muted-foreground",
            if pending {
                span { class: "size-2 shrink-0 animate-pulse rounded-full bg-primary", aria_hidden: true }
            }
            span { class: "min-w-0 flex-1 truncate", role: "status", title: label, "{label}" }
            if pending {
                Elapsed {}
            } else if chat.turn_state == AiTurnState::Disconnected {
                button { class: "min-h-10 px-2 font-medium text-primary", r#type: "button", onclick: move |_| on_reconnect.call(()), "Reconnect" }
            } else if resume && can_continue {
                button { class: "min-h-10 px-2 font-medium text-primary", r#type: "button", onclick: move |_| on_continue.call(()), "Continue" }
            }
        }
    }
}

// Keep one-second updates local: never rerender the transcript for the timer.
#[component]
fn Elapsed() -> Element {
    let mut seconds = use_signal(|| 0_u64);
    use_future(move || async move {
        let start = web_time::Instant::now();
        loop {
            dioxus_sdk_time::sleep(std::time::Duration::from_secs(1)).await;
            seconds.set(start.elapsed().as_secs());
        }
    });
    let elapsed = seconds();
    rsx! { span { class: "tabular-nums", title: "Time watching this response", {format!("{}:{:02}", elapsed / 60, elapsed % 60)} } }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tool_after_assistant_text_is_not_a_final_reply() {
        let mut chat = AiConversation {
            turn_state: AiTurnState::Completed,
            messages: vec![crate::AiMessage {
                id: "message".into(),
                role: AiRole::Assistant,
                content: "I'll check.".into(),
                ..Default::default()
            }],
            item_order: vec!["message".into(), "tool".into()],
            ..Default::default()
        };
        assert_eq!(outcome(&chat), ("No final reply", true));
        chat.turn_state = AiTurnState::Disconnected;
        assert!(!outcome(&chat).1);
        chat.item_order.pop();
        chat.turn_state = AiTurnState::Completed;
        assert_eq!(outcome(&chat), ("Response complete", false));
    }
}
