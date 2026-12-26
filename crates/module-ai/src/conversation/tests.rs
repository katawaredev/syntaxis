use super::*;

#[test]
fn failed_tool_retains_its_name_and_failure_status() {
    let mut conversation = AiConversation::default();
    apply_event_to_conversation(
        &mut conversation,
        &AiEvent::ToolStarted {
            id: "read-1".into(),
            name: "read".into(),
        },
    );
    apply_event_to_conversation(
        &mut conversation,
        &AiEvent::ToolFailed {
            id: "read-1".into(),
            output: "File missing".into(),
            duration_ms: Some(1234),
        },
    );
    assert!(
        matches!(&conversation.activity[0], AiActivity::Tool { name, status: AiMessageStatus::Failed, output, duration_ms: Some(1234), .. } if name == "read" && output == "File missing")
    );
}

#[test]
fn reconnect_snapshot_replaces_stale_running_state_and_model() {
    let mut conversation = AiConversation {
        id: "chat".into(),
        running: true,
        ..AiConversation::default()
    };
    let refreshed = AiConversation {
        id: "chat".into(),
        selected_model_id: Some("provider/model".into()),
        status_message: "Ready".into(),
        ..AiConversation::default()
    };
    apply_event_to_conversation(
        &mut conversation,
        &AiEvent::ConversationUpdated(Box::new(refreshed.clone())),
    );
    assert_eq!(conversation, refreshed);
}

#[test]
fn disconnected_stream_finishes_partial_messages_without_changing_completed_ones() {
    let mut conversation = AiConversation {
        running: true,
        pending_messages: 1,
        steering_queue: vec!["queued".into()],
        ..AiConversation::default()
    };
    for (id, status) in [
        ("done", AiMessageStatus::Complete),
        ("partial", AiMessageStatus::Streaming),
    ] {
        conversation.messages.push(AiMessage {
            id: id.into(),
            status,
            ..AiMessage::default()
        });
    }
    upsert_tool(
        &mut conversation,
        "tool",
        "bash",
        String::new(),
        AiMessageStatus::Running,
        None,
    );
    finish_inflight(&mut conversation, AiMessageStatus::Failed);
    assert!(!conversation.running);
    assert_eq!(conversation.pending_messages, 0);
    assert!(conversation.steering_queue.is_empty());
    assert_eq!(conversation.messages[0].status, AiMessageStatus::Complete);
    assert_eq!(conversation.messages[1].status, AiMessageStatus::Failed);
    assert!(matches!(
        conversation.activity[0],
        AiActivity::Tool {
            status: AiMessageStatus::Failed,
            ..
        }
    ));
}

#[test]
fn stream_end_does_not_turn_a_failed_reply_into_a_stopped_reply() {
    let mut chat = AiConversation {
        running: true,
        ..AiConversation::default()
    };
    apply_event_to_conversation(
        &mut chat,
        &AiEvent::AssistantDelta {
            message_id: "reply".into(),
            text: "partial".into(),
        },
    );
    apply_event_to_conversation(
        &mut chat,
        &AiEvent::Failed {
            message: "Provider unavailable".into(),
        },
    );
    finish_inflight(&mut chat, AiMessageStatus::Stopped);

    assert_eq!(chat.messages[0].status, AiMessageStatus::Failed);
    assert_eq!(chat.messages[0].content, "partial");
    assert_eq!(chat.status_message, "Provider unavailable");
    assert!(!chat.running);
}

#[test]
fn streamed_deltas_are_reconciled_with_the_completed_message() {
    let mut conversation = AiConversation::default();
    apply_event_to_conversation(
        &mut conversation,
        &AiEvent::AssistantDelta {
            message_id: "assistant-1".into(),
            text: "hel".into(),
        },
    );
    apply_event_to_conversation(
        &mut conversation,
        &AiEvent::AssistantDelta {
            message_id: "assistant-1".into(),
            text: "lo".into(),
        },
    );
    apply_event_to_conversation(
        &mut conversation,
        &AiEvent::AssistantCompleted(AiMessage {
            id: "assistant-1".into(),
            role: AiRole::Assistant,
            content: "hello!".into(),
            ..AiMessage::default()
        }),
    );

    assert_eq!(conversation.messages.len(), 1);
    assert_eq!(conversation.messages[0].content, "hello!");
}

#[test]
fn repeated_user_events_are_idempotent() {
    let mut conversation = AiConversation::default();
    let event = AiEvent::UserMessage(AiMessage {
        id: "user-1".into(),
        role: AiRole::User,
        content: "question".into(),
        ..AiMessage::default()
    });
    apply_event_to_conversation(&mut conversation, &event);
    apply_event_to_conversation(&mut conversation, &event);
    assert_eq!(conversation.messages.len(), 1);
}

#[test]
fn replay_enriches_entry_ids_without_collapsing_repeated_prompts() {
    let mut chat = AiConversation::default();
    for (id, entry) in [("a", None), ("a", Some("entry")), ("a", None), ("b", None)] {
        apply_event_to_conversation(
            &mut chat,
            &AiEvent::UserMessage(AiMessage {
                id: id.into(),
                content: "continue".into(),
                entry_id: entry.map(str::to_owned),
                ..AiMessage::default()
            }),
        );
    }
    assert_eq!(chat.item_order, ["a", "b"]);
    assert_eq!(chat.messages.len(), 2);
    assert_eq!(chat.messages[0].entry_id.as_deref(), Some("entry"));
}

#[test]
fn reconnect_replaces_partial_text_before_continuing_the_same_reply() {
    let mut chat = AiConversation::default();
    let delta = |text: &str| AiEvent::AssistantDelta {
        message_id: "reply".into(),
        text: text.into(),
    };
    apply_event_to_conversation(&mut chat, &delta("hel"));
    let mut restored = chat.clone();
    restored.messages[0].content = "hello".into();
    apply_event_to_conversation(&mut chat, &AiEvent::ConversationUpdated(Box::new(restored)));
    apply_event_to_conversation(&mut chat, &delta("!"));
    assert_eq!(chat.item_order, ["reply"]);
    assert_eq!(chat.messages[0].content, "hello!");
}

#[test]
fn authoritative_user_event_replaces_the_local_placeholder() {
    let mut conversation = AiConversation::default();
    conversation.messages.push(AiMessage {
        id: "local-user".into(),
        role: AiRole::User,
        content: "question".into(),
        ..AiMessage::default()
    });
    conversation.item_order.push("local-user".into());

    apply_event_to_conversation(
        &mut conversation,
        &AiEvent::UserMessage(AiMessage {
            id: "user-1".into(),
            entry_id: Some("entry-1".into()),
            role: AiRole::User,
            content: "question".into(),
            ..AiMessage::default()
        }),
    );

    assert_eq!(conversation.messages.len(), 1);
    assert_eq!(conversation.messages[0].id, "user-1");
    assert_eq!(
        conversation.messages[0].entry_id.as_deref(),
        Some("entry-1")
    );
    assert_eq!(conversation.item_order, vec!["user-1".to_owned()]);
}

#[test]
fn authoritative_activity_updates_preserve_terminal_status() {
    let mut conversation = AiConversation::default();
    let running = AiActivity::Tool {
        id: "tool-1".into(),
        name: "shell".into(),
        summary: "Running tests".into(),
        output: String::new(),
        args: None,
        details: None,
        args_truncated: false,
        details_truncated: false,
        duration_ms: None,
        status: AiMessageStatus::Running,
    };
    apply_event_to_conversation(&mut conversation, &AiEvent::ActivityUpdated(running));
    let failed = AiActivity::Tool {
        id: "tool-1".into(),
        name: "shell".into(),
        summary: "Running tests".into(),
        output: "failed".into(),
        args: None,
        details: None,
        args_truncated: false,
        details_truncated: false,
        duration_ms: Some(1234),
        status: AiMessageStatus::Failed,
    };
    apply_event_to_conversation(&mut conversation, &AiEvent::ActivityUpdated(failed));

    assert_eq!(conversation.activity.len(), 1);
    assert!(matches!(
        conversation.activity[0],
        AiActivity::Tool {
            status: AiMessageStatus::Failed,
            ..
        }
    ));
}
