//! Canonical runtime-neutral AI views and capability ports.

mod conversation;
mod message;
mod models;
mod ports;
mod provider_accounts;
mod session;
mod usage;
mod view;
pub use conversation::apply_event_to_conversation;

pub use models::{
    AiActivity, AiAdvancedSettings, AiAuthEvent, AiAuthFlow, AiAuthPrompt, AiAuthPromptOption,
    AiClientEvent, AiCommand, AiConversation, AiConversationMatch, AiConversationSummary, AiEvent,
    AiExtension, AiExtensionAction, AiExtensionPage, AiExtensionRequest, AiExtensionWidget,
    AiFeatureSummary, AiGeneralSetting, AiGeneralSettingKind, AiImageAttachment, AiManagedFeature,
    AiMessage, AiMessageStatus, AiModel, AiModelCost, AiModelPreferences, AiPrompt,
    AiPromptDelivery, AiPromptTemplate, AiProviderAccount, AiProviderAuthKind,
    AiProviderAuthMethod, AiProviderSettings, AiResourceScope, AiRole, AiSkill, AiSkillCatalogView,
    AiSkillSearchPage, AiSkillSearchResult, AiThinkingLevel, AiTurnState, AiUsage,
};
pub use ports::{
    AiClientEventStream, AiClientPort, AiConversationPort, AiEventStream, AiExtensionsPort,
    AiGeneralSettingsPort, AiManagedFeaturePort, AiModelPort, AiPorts, AiProviderAuthPort,
    AiResourcesPort, AiSettingsPort, AiWorktreePort,
};
pub use session::{AiUiState, use_ai_ui_state};
pub use view::{AiSettingsView, AiView};

#[must_use]
pub fn draft_storage_prefix(workspace_id: &str) -> String {
    format!("syntaxis:ai-draft:{workspace_id}:")
}
