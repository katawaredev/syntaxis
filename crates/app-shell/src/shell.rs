use crate::{AiQuery, Route};
use dioxus::prelude::*;
use syntaxis_app_contracts::PortHandle;
use syntaxis_module_files::{FilesBeforeUnloadPort, FilesController, FilesQuery, FilesUiState};
use syntaxis_module_terminal::TerminalQuery;
use syntaxis_ui::prelude::{
    AppIcon, Button, ButtonKind, DialogActions, DialogForm, Icon, Modal, ProjectIcon,
    RuntimeStatusPopover, SkipLink, StatusBadge, Tone, WorkspaceHeader, WorkspaceModuleNav,
};
use syntaxis_workspace::{WorkspaceRecord, WorkspaceSection};

#[component]
pub fn WorkspaceShellFrame(
    workspace: WorkspaceRecord,
    active: WorkspaceSection,
    section_title: String,
    runtime_label: String,
    runtime_message: String,
    #[props(default = Tone::Neutral)] runtime_tone: Tone,
    header_actions: Element,
    children: Element,
) -> Element {
    let slug = workspace.slug.clone();
    let page_title = format!("{} · {section_title}", workspace.name);
    let files_ui = use_context::<FilesUiState>();
    let files_controller = use_context::<FilesController>();
    let mut pending_navigation = use_signal(|| None::<Route>);
    let dirty = files_ui.has_dirty();
    let navigator = use_navigator();
    let beforeunload = use_context::<crate::AppServices>()
        .files()
        .and_then(|files| files.beforeunload())
        .cloned();
    use_beforeunload_guard(files_ui, beforeunload);
    rsx! {
        document::Title { "{page_title}" }
        main { class: "app-viewport flex w-full flex-col overflow-hidden",
            SkipLink { target_id: "workspace-main-content" }
            WorkspaceHeader {
                // Leaving this shell drops its in-memory Files controller.
                button {
                    class: "inline-flex size-8.5 items-center justify-center rounded-lg text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
                    r#type: "button",
                    onclick: move |_| {
                        if dirty {
                            pending_navigation.set(Some(Route::Home {}));
                        } else {
                            navigator.push(Route::Home {});
                        }
                    },
                    title: "Back to projects",
                    "aria-label": "Back to projects",
                    "←"
                }
                ProjectIcon { name: workspace.name.clone(), icon: workspace.icon.clone(), compact: true }
                div { class: "flex min-w-0 items-center gap-2",
                    strong { class: "truncate text-[13px]", "{workspace.name}" }
                    StatusBadge { label: runtime_label, tone: runtime_tone }
                }
                div { class: "ml-auto flex items-center gap-1 pr-2 text-[11px] text-muted-foreground",
                    RuntimeStatusPopover { message: runtime_message, tone: runtime_tone }
                    {header_actions}
                }
            }
            div { id: "workspace-main-content", tabindex: "-1", class: "min-h-0 flex-1 overflow-hidden", {children} }
            // The Files controller stays mounted while switching workspace modules.
            WorkspaceModuleNav {
                ShellNavItem { label: "Files", icon: AppIcon::Folder, active: active == WorkspaceSection::Files, to: Route::Files { slug: slug.clone(), query: FilesQuery::default() } }
                ShellNavItem { label: "Terminal", icon: AppIcon::Terminal, active: active == WorkspaceSection::Terminal, to: Route::Terminal { slug: slug.clone(), query: TerminalQuery::default() } }
                ShellNavItem { label: "Git", icon: AppIcon::GitBranch, active: active == WorkspaceSection::Git, to: Route::Git { slug: slug.clone() } }
                ShellNavItem { label: "Preview", icon: AppIcon::Eye, active: active == WorkspaceSection::Preview, to: Route::Preview { slug: slug.clone() } }
                ShellNavItem { label: "AI", icon: AppIcon::Bot, active: active == WorkspaceSection::Ai, to: Route::Ai { slug: slug.clone(), query: AiQuery::default() } }
            }
        }
        if let Some(target) = pending_navigation() {
            Modal {
                title: "Leave with unsaved changes?",
                description: "One or more editor documents have unsaved changes.",
                on_close: move |()| pending_navigation.set(None),
                DialogForm {
                    DialogActions {
                        Button { label: "Stay", kind: ButtonKind::Ghost, onclick: move |_| pending_navigation.set(None) }
                        Button { label: "Discard and leave", kind: ButtonKind::Danger, onclick: move |_| {
                            files_ui.reset();
                            files_controller.reset();
                            pending_navigation.set(None);
                            navigator.push(target.clone());
                        } }
                    }
                }
            }
        }
    }
}

fn use_beforeunload_guard(
    files_ui: FilesUiState,
    beforeunload: Option<PortHandle<dyn FilesBeforeUnloadPort>>,
) {
    let effect_beforeunload = beforeunload.clone();
    use_effect(move || {
        let dirty = files_ui.has_dirty();
        if let Some(beforeunload) = &effect_beforeunload {
            beforeunload.set_dirty(dirty);
        }
    });

    use_drop(move || {
        if let Some(beforeunload) = beforeunload {
            beforeunload.set_dirty(false);
        }
    });
}

#[component]
fn ShellNavItem(label: String, icon: AppIcon, active: bool, to: Route) -> Element {
    rsx! {
        Link {
            class: if active { "flex w-26 flex-col items-center justify-center gap-1 border-t-2 border-transparent bg-transparent px-2.5 pt-2 pb-1.5 text-foreground max-md:w-1/5 max-md:pb-2" } else { "flex w-26 flex-col items-center justify-center gap-1 border-t-2 border-transparent bg-transparent px-2.5 pt-2 pb-1.5 text-muted-foreground hover:bg-accent/50 hover:text-foreground max-md:w-1/5 max-md:pb-2" },
            "aria-current": if active { "page" },
            to,
            span { class: "h-5 text-base leading-5", Icon { icon, size: 18 } }
            small { class: "text-[10px]", "{label}" }
        }
    }
}
