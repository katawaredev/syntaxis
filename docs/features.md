# Features and limitations

This page describes the self-hosted server app, a single-user workspace for
projects on a trusted server. To try Syntaxis without a server, start with the
[browser walkthrough](../apps/browser/README.md#try-it). Compare the two apps in
the [runtime guide](runtimes.md).

## Projects

The home screen can:

- register an existing folder below the projects root;
- clone a Git repository over HTTPS or SSH;
- scaffold a project in an interactive terminal;
- remember recent projects and their last active section;
- store project notes;
- bootstrap or update Mise-managed tools;
- clean ignored files and runtime caches;
- unregister a project, with a separate option to delete its files.

A workspace is a registered folder, not an isolated VM or container. All workspaces share the
runtime user, home directory, credentials, tools, and machine resources.

## Files and editor

The Files module provides:

- create, rename, move, and delete operations;
- project and file-name search;
- multiple open files;
- find and replace with case, whole-word, and regular-expression modes;
- go to line;
- syntax highlighting and image viewing;
- Git change markers and file diffs;
- unsaved-change prompts;
- optional diagnostics and semantic completions.

The editor supports focused work from a small screen. It does not provide a general extension
marketplace, integrated debugging, notebooks, a test explorer, or the full refactoring surface of a
mature desktop IDE.

Editor-owned CodeMirror features can be enabled or replaced while an editor is open. Loading
arbitrary third-party CodeMirror packages at runtime is intentionally not supported; those packages
would need a reviewed registry and browser-side dependency boundary rather than a simple settings
toggle.

### Code intelligence

In the server app, code intelligence starts only while enabled for a supported
document. Syntaxis runs at most one primary language server and one
project-specific supplementary server for the active file.

Supported project types include Rust, JavaScript, TypeScript, Python, Go, HTML, CSS/SCSS, JSON,
YAML, TOML, shell, Terraform, PHP, Ruby, Vue, Svelte, and Astro. Tailwind can run as a supplementary
server when detected.

Language servers are resolved through Mise. Compatible Node-based servers in the project root's
`node_modules/.bin` may be used before a Mise-managed server. Yarn Plug'n'Play and nested local
installations currently fall back to Mise.

### Bootstrap

For a project without Mise configuration, **Bootstrap** can infer a toolchain and language servers.
Accepted tools are written to the checkout-local `mise.local.toml`.

Existing Mise configuration remains authoritative: Syntaxis can trust and install its declared tools
but does not rewrite it. Tool installation executes third-party software; review the proposal first.

## Terminal

Terminal sessions are real shells on the Syntaxis runtime. The module supports:

- multiple named sessions per workspace;
- reconnection after leaving the page;
- scrollback and resizing;
- touch scrolling and a mobile key row;
- links from recognized source locations to the editor;
- saved and scaffold commands.

Commands run with the runtime user's permissions. Use a process supervisor when an application must
survive a Syntaxis container or host restart.

## Git

The Git module supports:

- repository initialization and status;
- staged and unstaged diffs;
- stage, unstage, discard, and discard-all actions;
- commits and signing retries;
- branches, tags, remotes, history, and worktrees;
- fetch, pull, push, and guarded force-push flows;
- comparison and common merge operations.

Before saving a new or changed remote URL, Syntaxis performs a short, non-interactive reachability
check. A failed check is advisory because private repositories, missing credentials, and temporary
network failures are indistinguishable from a nonexistent repository; **Save anyway** remains
available.

Git uses the runtime user's environment. The supplied Compose deployment mounts host SSH
configuration read-only and GnuPG configuration read/write. Pull requests, protected branches, and
server-side policy remain the responsibility of the Git provider.

## Preview

In the server app, Preview connects to a runtime port or an HTTP(S) origin reachable from the runtime. On
Linux, Syntaxis suggests listening HTTP processes whose working directory is inside the current
workspace.

The compact play/stop control can run an auto-suggested or custom workspace command. Stopping first
terminates the process started by Syntaxis and then runs the optional cleanup command. Commands are
saved per workspace.

The gateway proxies HTTP and WebSocket traffic. A preview can open inside Syntaxis or in a separate
window.

Previews are private by default. One separate share URL can be created and revoked without stopping
the private preview. Preview URLs are bearer credentials: anyone with the complete URL can use it
while it remains active.

When you access Syntaxis through an HTTPS domain, both private previews and share
links need wildcard DNS and TLS. See [Application previews](deployment.md#application-previews).

When the browser deployment configures an isolated preview origin, Preview can
start and stop web servers in the Linux guest and connect to their ports over
HTTP. The page stays connected while you switch modules within the workspace. See
[Linux server preview](../apps/browser/README.md#linux-server-preview).

To inspect an HTML document, open it in Files and select **Show HTML preview**.
The editor renders the current buffer in a sandbox, including unsaved changes.
Select **Show HTML source** to return to editing.

## Pi integration

The server app's AI module is a client for an installed [Pi coding agent](https://pi.dev/).
Each active chat uses a real `pi --mode rpc` process, and saved chats remain Pi sessions.

The interface supports multiple chats, streaming tool activity, attachments, message editing,
steering, follow-ups, and selected Pi resource management. Working chats continue when you navigate
away; settled sessions may be stopped and resumed to limit idle resource use.

Completed assistant responses have a read-aloud control when the browser exposes speech synthesis.
Speech uses the browser and device voice directly; Syntaxis does not upload or store generated audio.

Favourite models and each model's last reasoning effort are stored globally on the Syntaxis server,
so they follow the user between devices. Models removed from the current Pi catalog are pruned from
those preferences automatically.

Syntaxis does not provide model access. See [Pi integration](pi-management.md).
The standalone browser app runs Pi in its Linux guest; see [Browser AI](browser-ai.md).

## Storage and cleanup

- **Cleanup files** removes selected Git-ignored entries from one project while excluding common
  local secrets such as `.env`, `.envrc`, `.direnv`, and `*.local`.
- **Prune unused tools** removes inactive Mise tool versions.
- **Remove all tools** removes all Mise-managed tools and their download cache.
- **Clear runtime caches** removes broad language and build caches.
- **Remove workspace** unregisters a project; deleting its directory is a separate choice.
- **Delete chat** permanently removes its Pi session.

Destructive actions have no application trash or recovery area.

## Main limitations

- Syntaxis is single-user and has no roles, teams, per-project permissions, or audit logs.
- Workspaces share one trusted runtime and are not isolated.
- Syntaxis runs on or beside the development machine; it is not a general SSH client.
- The documented production client is the web application.
- Offline editing is not supported.
- Project scripts, tool bootstrap, terminal commands, Pi skills, and extensions can execute code as
  the runtime user.
