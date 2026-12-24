use std::sync::OnceLock;

use dioxus::{
    fullstack::{TypedWebsocket, WebSocketOptions, Websocket},
    prelude::ServerFnError,
};
use syntaxis_agent::{AgentError, AgentErrorCode, ClientMessage, PROTOCOL_VERSION, ServerMessage};
use syntaxis_agent_host::HostAgentManager;
use syntaxis_notifications::{
    NotificationClientMessage, NotificationServerMessage,
    PROTOCOL_VERSION as NOTIFICATION_PROTOCOL_VERSION,
};
use syntaxis_notifications_host::notifications;
use syntaxis_workspace::WorkspaceId;

use super::AgentEncoding;

mod management;
mod model_preferences;
pub(super) use management::{
    browse_pi_skills, cancel_pi_provider_login, delete_pi_skill, delete_prompt_template,
    install_pi_skill, logout_pi_provider, manage_pi_package, pi_advanced_settings,
    pi_global_instructions, pi_packages, pi_provider_login_status, pi_providers, pi_settings,
    pi_skills, prompt_templates, respond_to_pi_provider_login, save_pi_advanced_settings,
    save_pi_global_instructions, save_pi_skill, save_prompt_template, search_pi_skills,
    skill_catalog_available, start_pi_provider_login, update_pi, update_pi_setting,
};
pub(super) async fn sync_model_preferences(
    workspace_id: WorkspaceId,
    available_models: Vec<String>,
) -> Result<super::ModelPreferences, ServerFnError> {
    crate::workspace::api::server::workspace_by_id(&workspace_id).await?;
    model_preferences::sync(workspace_id, &available_models)
}

pub(super) async fn set_favourite_model(
    workspace_id: WorkspaceId,
    model_key: String,
    favourite: bool,
) -> Result<super::ModelPreferences, ServerFnError> {
    crate::workspace::api::server::workspace_by_id(&workspace_id).await?;
    model_preferences::set_favourite(workspace_id, model_key, favourite)
}

pub(super) async fn set_model_effort(
    workspace_id: WorkspaceId,
    model_key: String,
    effort: syntaxis_agent::ThinkingLevel,
) -> Result<super::ModelPreferences, ServerFnError> {
    crate::workspace::api::server::workspace_by_id(&workspace_id).await?;
    model_preferences::set_effort(workspace_id, model_key, effort)
}

const HANDSHAKE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);
static AGENTS: OnceLock<HostAgentManager> = OnceLock::new();

#[expect(
    clippy::too_many_lines,
    reason = "the websocket dispatcher keeps the complete workspace-level AI protocol in one place"
)]
pub(super) async fn agent_socket(
    workspace_id: WorkspaceId,
    options: WebSocketOptions,
) -> Result<Websocket<ClientMessage, ServerMessage, AgentEncoding>, ServerFnError> {
    let workspace = crate::workspace::api::server::workspace_by_id(&workspace_id).await?;
    let agent = agents().workspace(&workspace);
    Ok(options.on_upgrade(
        move |mut socket: TypedWebsocket<ClientMessage, ServerMessage, AgentEncoding>| async move {
            let Ok(Ok(handshake)) = tokio::time::timeout(HANDSHAKE_TIMEOUT, socket.recv()).await
            else {
                let _ = socket
                    .send(ServerMessage::Error {
                        error: AgentError::new(
                            AgentErrorCode::InvalidProtocol,
                            "AI protocol handshake required",
                        ),
                    })
                    .await;
                return;
            };
            if let Err(error) = handshake.validate_handshake() {
                let _ = socket.send(ServerMessage::Error { error }).await;
                return;
            }
            if socket
                .send(ServerMessage::Hello {
                    version: PROTOCOL_VERSION,
                })
                .await
                .is_err()
                || socket
                    .send(ServerMessage::Sessions {
                        sessions: agent.sessions(),
                    })
                    .await
                    .is_err()
            {
                return;
            }

            let mut events = agent.subscribe();
            let mut selected_session_id = None::<String>;
            loop {
                tokio::select! {
                    incoming = socket.recv() => {
                        let Ok(message) = incoming else { break; };
                        let result = match message {
                            ClientMessage::Ping { nonce } => {
                                if socket.send(ServerMessage::Pong { nonce }).await.is_err() {
                                    break;
                                }
                                continue;
                            }
                            ClientMessage::CreateSession => agent.create_session().await.map(|(session_id, snapshot)| {
                                ServerMessage::SelectedSession { session_id, snapshot }
                            }),
                            ClientMessage::SelectSession { session_id } => agent.select_session(&session_id).await.map(|snapshot| {
                                ServerMessage::SelectedSession { session_id, snapshot }
                            }),
                            ClientMessage::DeleteSession { session_id } => agent.delete_session(&session_id).await.map(|()| {
                                ServerMessage::Sessions { sessions: agent.sessions() }
                            }),
                            ClientMessage::RenameSession { session_id, name } => agent.rename_session(&session_id, &name).await.map(|()| {
                                ServerMessage::Sessions { sessions: agent.sessions() }
                            }),
                            ClientMessage::SessionAction { session_id, action } => {
                                agent.handle(&session_id, *action).await.map(|()| ServerMessage::Sessions { sessions: agent.sessions() })
                            }
                            _ => Err(AgentError::new(
                                AgentErrorCode::InvalidRequest,
                                "A workspace-level AI action is required",
                            )),
                        };
                        match result {
                            Ok(message) => {
                                if let ServerMessage::SelectedSession { session_id, .. } = &message {
                                    selected_session_id = Some(session_id.clone());
                                } else if let ServerMessage::Sessions { sessions } = &message
                                    && selected_session_id.as_ref().is_some_and(|selected| {
                                        !sessions.iter().any(|session| session.id == *selected)
                                    })
                                {
                                    selected_session_id = None;
                                }
                                if socket.send(message).await.is_err() {
                                    break;
                                }
                            }
                            Err(error) => {
                            if socket.send(ServerMessage::Error { error }).await.is_err() {
                                break;
                            }
                            }
                        }
                    }
                    event = events.recv() => match event {
                        Ok(message) => {
                            if socket.send(message).await.is_err() {
                                break;
                            }
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                            // Discard the retained backlog before reading the replacement
                            // snapshot. Replaying its deltas would duplicate streamed text.
                            events = agent.subscribe();
                            if socket.send(ServerMessage::Sessions { sessions: agent.sessions() }).await.is_err() {
                                break;
                            }
                            if let Some(session_id) = selected_session_id.clone() {
                                match agent.select_session(&session_id).await {
                                    Ok(snapshot) => {
                                        if socket.send(ServerMessage::SelectedSession {
                                            session_id,
                                            snapshot,
                                        }).await.is_err() {
                                            break;
                                        }
                                    }
                                    Err(error) => {
                                        if socket.send(ServerMessage::Error { error }).await.is_err() {
                                            break;
                                        }
                                    }
                                }
                            }
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
            }
        },
    ))
}

fn agents() -> &'static HostAgentManager {
    AGENTS.get_or_init(HostAgentManager::default)
}

pub(super) async fn search_conversations(
    workspace_id: WorkspaceId,
    query: String,
) -> Result<Vec<syntaxis_agent::ConversationSearchResult>, ServerFnError> {
    let query = query.trim().to_owned();
    let query_chars = query.chars().count();
    if query_chars < 2 {
        return Ok(Vec::new());
    }
    if query_chars > 200 {
        return Err(ServerFnError::ServerError {
            message: "Conversation search is limited to 200 characters".into(),
            code: 400,
            details: None,
        });
    }
    let workspace = crate::workspace::api::server::workspace_by_id(&workspace_id).await?;
    let agent = agents().workspace(&workspace);
    tokio::task::spawn_blocking(move || agent.search_sessions(&query))
        .await
        .map_err(|error| ServerFnError::ServerError {
            message: format!("Could not search conversations: {error}"),
            code: 500,
            details: None,
        })
}

pub(super) async fn reload_pi_agent_runtime(
    workspace_id: WorkspaceId,
) -> Result<(), ServerFnError> {
    crate::workspace::api::server::workspace_by_id(&workspace_id).await?;
    agents().close_workspace(&workspace_id);
    Ok(())
}

pub(super) async fn notification_socket(
    options: WebSocketOptions,
) -> Result<
    Websocket<NotificationClientMessage, NotificationServerMessage, AgentEncoding>,
    ServerFnError,
> {
    let notifications = notifications();
    Ok(options.on_upgrade(
        move |mut socket: TypedWebsocket<
            NotificationClientMessage,
            NotificationServerMessage,
            AgentEncoding,
        >| async move {
            let Ok(Ok(NotificationClientMessage::Hello { version })) =
                tokio::time::timeout(HANDSHAKE_TIMEOUT, socket.recv()).await
            else {
                let _ = socket
                    .send(NotificationServerMessage::Error {
                        message: "Notification protocol handshake required".into(),
                    })
                    .await;
                return;
            };
            if version != NOTIFICATION_PROTOCOL_VERSION {
                let _ = socket
                    .send(NotificationServerMessage::Error {
                        message: "Unsupported notification protocol version".into(),
                    })
                    .await;
                return;
            }
            if socket
                .send(NotificationServerMessage::Hello {
                    version: NOTIFICATION_PROTOCOL_VERSION,
                })
                .await
                .is_err()
                || socket
                    .send(NotificationServerMessage::Snapshot {
                        notifications: notifications.snapshot(),
                    })
                    .await
                    .is_err()
            {
                return;
            }
            let mut events = notifications.subscribe();
            loop {
                tokio::select! {
                    incoming = socket.recv() => {
                        let Ok(message) = incoming else { break; };
                        match message {
                            NotificationClientMessage::Clear { workspace_id, target } => {
                                notifications.clear(&workspace_id, &target);
                            }
                            NotificationClientMessage::Ping { nonce } => {
                                if socket.send(NotificationServerMessage::Pong { nonce }).await.is_err() {
                                    break;
                                }
                            }
                            NotificationClientMessage::Hello { .. } => {
                                if socket.send(NotificationServerMessage::Error {
                                    message: "The notification handshake is already complete".into(),
                                }).await.is_err() {
                                    break;
                                }
                            }
                        }
                    }
                    event = events.recv() => match event {
                        Ok(message) => {
                            if socket.send(message).await.is_err() {
                                break;
                            }
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                            if socket.send(NotificationServerMessage::Snapshot {
                                notifications: notifications.snapshot(),
                            }).await.is_err() {
                                break;
                            }
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
            }
        },
    ))
}

pub(crate) fn close_workspace(workspace_id: &WorkspaceId) {
    agents().close_workspace(workspace_id);
}
