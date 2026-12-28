//! Model browsing state stays local to the picker, not the conversation stream.

use std::collections::{BTreeSet, HashMap};

use dioxus::prelude::*;
use syntaxis_ui::prelude::{AppIcon, Icon};
use syntaxis_workspace::WorkspaceRecord;

use super::AiModelRow;
use crate::{AiConversation, AiModel, AiModelPreferences, AiPorts, AiThinkingLevel};

// Own requests in the picker: filtering or moving a row to Favourites unmounts it.
pub(super) fn use_favourite_action(
    workspace: &WorkspaceRecord,
    mut preferences: Signal<AiModelPreferences>,
    mut revision: Signal<u64>,
    mut error: Signal<Option<String>>,
) -> (Signal<bool>, EventHandler<String>) {
    let mut saving = use_signal(|| false);
    let port = use_context::<AiPorts>().models().cloned();
    let workspace = workspace.clone();
    let action = EventHandler::new(move |id: String| {
        let Some(port) = port.clone() else { return };
        if *saving.peek() {
            return;
        }
        saving.set(true);
        *revision.write() += 1;
        let previous = preferences.peek().favourites.clone();
        let add = !previous.contains(&id);
        preferences.with_mut(|prefs| {
            if add {
                prefs.favourites.insert(0, id.clone());
            } else {
                prefs.favourites.retain(|item| item != &id);
            }
        });
        let workspace = workspace.clone();
        spawn(async move {
            let result = port.set_favourite(&workspace, &id, add).await;
            saving.set(false);
            match result {
                Ok(updated) => preferences.write().favourites = updated.favourites,
                Err(problem) => {
                    preferences.write().favourites = previous;
                    error.set(Some(problem.message));
                }
            }
        });
    });
    (saving, action)
}

pub(super) fn use_selection_action(
    workspace: &WorkspaceRecord,
    mut conversation: Signal<AiConversation>,
    preferences: Signal<AiModelPreferences>,
    mut open: Signal<bool>,
    disabled: bool,
    mut error: Signal<Option<String>>,
) -> (Signal<bool>, EventHandler<AiModel>) {
    let mut selecting = use_signal(|| false);
    let port = use_context::<AiPorts>().models().cloned();
    let workspace = workspace.clone();
    let action = EventHandler::new(move |model: AiModel| {
        let Some(port) = port.clone() else { return };
        if disabled || *selecting.peek() {
            return;
        }
        selecting.set(true);
        let workspace = workspace.clone();
        let id = conversation.peek().id.clone();
        let remembered = preferences
            .peek()
            .efforts
            .get(&model.id)
            .copied()
            .filter(|level| model.thinking_levels.contains(level));
        spawn(async move {
            let result = port.select_model(&workspace, &id, &model.id).await;
            if conversation.peek().id != id {
                selecting.set(false);
                return;
            }
            if let Err(problem) = result {
                selecting.set(false);
                error.set(Some(problem.message));
                return;
            }
            conversation.with_mut(|chat| {
                chat.selected_model_id = Some(model.id.clone());
                if !model.thinking_levels.contains(&chat.thinking_level) {
                    chat.thinking_level = model
                        .thinking_levels
                        .first()
                        .copied()
                        .unwrap_or(AiThinkingLevel::Off);
                }
            });
            open.set(false);
            if let Some(level) = remembered {
                let result = port.select_thinking_level(&workspace, &id, level).await;
                if conversation.peek().id == id
                    && conversation.peek().selected_model_id.as_ref() == Some(&model.id)
                {
                    match result {
                        Ok(()) => conversation.write().thinking_level = level,
                        Err(problem) => error.set(Some(problem.message)),
                    }
                }
            }
            selecting.set(false);
        });
    });
    (selecting, action)
}

#[derive(Default)]
struct Catalog<'a> {
    favourites: Vec<&'a AiModel>,
    groups: Vec<(&'a str, Vec<&'a AiModel>)>,
}

fn catalog<'a>(
    models: &'a [AiModel],
    selected: Option<&str>,
    favourites: &[String],
    query: &str,
) -> Catalog<'a> {
    let query = query.trim().to_ascii_lowercase();
    let rank = favourites
        .iter()
        .enumerate()
        .map(|(i, id)| (id.as_str(), i))
        .collect::<HashMap<_, _>>();
    let mut result = Catalog::default();
    let mut others = Vec::new();
    for model in models {
        if Some(model.id.as_str()) == selected {
            continue;
        }
        if !(query.is_empty() || query == "free" && model.cost.is_free()) {
            let searchable =
                format!("{} {} {}", model.provider, model.label, model.id).to_ascii_lowercase();
            if !query
                .split_whitespace()
                .all(|word| searchable.contains(word))
            {
                continue;
            }
        }
        if rank.contains_key(model.id.as_str()) {
            result.favourites.push(model);
        } else {
            others.push(model);
        }
    }
    result
        .favourites
        .sort_by_key(|model| rank.get(model.id.as_str()).copied());
    others.sort_by_cached_key(|model| {
        (
            model.provider.to_lowercase(),
            model.provider.as_str(),
            model.label.to_lowercase(),
        )
    });
    for model in others {
        if let Some((_, rows)) = result
            .groups
            .last_mut()
            .filter(|(name, _)| *name == model.provider)
        {
            rows.push(model);
        } else {
            result.groups.push((&model.provider, vec![model]));
        }
    }
    result
}

#[component]
pub(super) fn ModelCatalog(
    models: Vec<AiModel>,
    selected_id: Option<String>,
    mut query: Signal<String>,
    mut collapsed: Signal<BTreeSet<String>>,
    preferences: Signal<AiModelPreferences>,
    open: Signal<bool>,
    selecting: bool,
    saving: bool,
    on_select: EventHandler<AiModel>,
    on_favourite: EventHandler<String>,
) -> Element {
    // Avoid sorting or creating rows while the picker is hidden.
    if !open() {
        return rsx! {};
    }
    let search = query();
    let searching = !search.trim().is_empty();
    let Catalog { favourites, groups } = catalog(
        &models,
        selected_id.as_deref(),
        &preferences.read().favourites,
        &search,
    );
    let all_closed = groups
        .iter()
        .all(|(name, _)| collapsed.read().contains(*name));
    let providers = groups
        .iter()
        .map(|(name, _)| (*name).to_owned())
        .collect::<Vec<_>>();
    rsx! {
        div { class: "flex items-center gap-2 border-b border-border p-2",
            div { class: "ai-model-picker-search flex h-9 min-w-0 flex-1 items-center gap-2 rounded-lg border border-input bg-background px-3 focus-within:ring-2 focus-within:ring-ring/35",
                Icon { icon: AppIcon::Search, size: 14 }
                input {
                    class: "min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-muted-foreground",
                    r#type: "search", name: "model-search", autocomplete: "off", value: search,
                    placeholder: "Search models or providers…", aria_label: "Search models or providers",
                    oninput: move |event| query.set(event.value()),
                }
            }
            if !searching && !groups.is_empty() {
                button {
                    class: "shrink-0 rounded px-2 py-2 text-[11px] font-medium text-primary hover:bg-accent",
                    r#type: "button",
                    onclick: move |_| {
                        let mut names = collapsed.write();
                        if all_closed {
                            for provider in &providers { names.remove(provider); }
                        } else {
                            names.extend(providers.iter().cloned());
                        }
                    },
                    if all_closed { "Expand all" } else { "Collapse all" }
                }
            }
        }
        div { class: "ai-model-picker-list max-h-[min(360px,55vh)] overflow-y-auto p-1.5",
            if favourites.is_empty() && groups.is_empty() {
                p { class: "px-3 py-6 text-center text-xs text-muted-foreground", role: "status",
                    if searching { "No other matching models. Try a provider name or clear the search." }
                    else if selected_id.is_some() { "No other models available." }
                    else { "No models available. Check Provider accounts in Settings." }
                }
            }
            if !favourites.is_empty() {
                p { class: "ai-provider-heading", Icon { icon: AppIcon::Favourite, size: 11 } "Favourites" }
                for model in favourites {
                    AiModelRow { key: "{model.id}", model: model.clone(), favourite: true, selecting, saving, on_select, on_favourite }
                }
            }
            for (provider, rows) in groups {
                section { key: "{provider}",
                    if searching {
                        h3 { class: "ai-provider-heading", "{provider}", span { class: "ml-auto", "{rows.len()}" } }
                    } else {
                        button {
                            class: "ai-provider-heading hover:bg-accent hover:text-foreground",
                            r#type: "button", aria_expanded: !collapsed.read().contains(provider),
                            onclick: {
                                let name = provider.to_owned();
                                move |_| {
                                    let mut names = collapsed.write();
                                    if !names.remove(&name) { names.insert(name.clone()); }
                                }
                            },
                            Icon { icon: AppIcon::ChevronDown, size: 13 }
                            span { class: "truncate", "{provider}" }
                            span { class: "ml-auto tabular-nums", "{rows.len()}" }
                        }
                    }
                    if searching || !collapsed.read().contains(provider) {
                        for model in rows {
                            AiModelRow { key: "{model.id}", model: model.clone(), favourite: false, selecting, saving, on_select, on_favourite }
                        }
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::AiModelCost;

    fn model(provider: &str, id: &str) -> AiModel {
        AiModel {
            id: id.into(),
            label: id.into(),
            provider: provider.into(),
            reasoning: false,
            thinking_levels: Vec::new(),
            supports_images: false,
            context_window: 0,
            max_tokens: 0,
            cost: AiModelCost::default(),
        }
    }

    #[test]
    fn current_and_favourite_models_do_not_repeat_in_provider_groups() {
        let models = [
            model("B", "one"),
            model("A", "two"),
            model("A", "three"),
            model("B", "four"),
        ];
        let result = catalog(&models, Some("two"), &["four".into(), "one".into()], "");
        assert_eq!(result.favourites, [&models[3], &models[0]]);
        assert_eq!(result.groups, [("A", vec![&models[2]])]);
    }

    #[test]
    fn search_combines_provider_and_model_terms_in_any_order() {
        let models = [
            model("Alpha", "small"),
            model("Beta", "small"),
            model("Alpha", "large"),
        ];
        let result = catalog(&models, None, &[], " SMALL  alpha ");
        assert_eq!(result.groups, [("Alpha", vec![&models[0]])]);
    }
}
