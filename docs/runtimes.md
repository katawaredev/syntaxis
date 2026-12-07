# Runtime guide

Syntaxis has two runtimes with a shared Dioxus UI. The server-backed app runs
tools wherever the server process runs. The standalone browser app runs tools in
the browser. The experimental Android shell connects to the server-backed app
in Termux or on a remote HTTPS server.

| Concern | Server-backed app | Standalone browser app |
| --- | --- | --- |
| Entry point | `apps/server`, package `syntaxis-server` | `apps/browser`, package `syntaxis-browser` |
| Adapter | `crates/runtime-remote` and host crates | `crates/runtime-browser` and browser crates |
| Launch | `just serve-server` | `just serve-browser` |
| Workspace | Ordinary server directories | Browser-private storage or an explicitly selected local directory |
| New projects | Exposed server directory and managed templates where available | Named projects in browser storage or a selected device folder, with templates running in unkernel |
| Terminal | Native server processes and project commands | unkernel Linux PTYs, detected project commands, live `/workspace` mount, per-project Linux `node_modules`, guest networking in workspace Settings |
| Preview | HTTP and WebSocket gateway for dev servers | [Guest HTTP preview](../apps/browser/README.md#linux-server-preview) on an isolated origin |
| Language servers | Native server processes | Installed guest processes over local stdio |
| AI | Pi coding-agent process over RPC | Native Pi in unkernel over RPC in the shared chat UI |
| Provider login | Provider accounts with Pi-managed API keys and subscriptions | Shared Provider accounts with Pi-managed credentials in the guest |
| AI state | Pi server sessions/configuration | Pi sessions and settings on each project's guest disk |
| AI resources and models | Server Pi runtime | Guest Pi runtime |
| Notifications | Server session events | Guest terminal and Pi events in the current tab |

In both runtimes, **Files → Show HTML preview** renders the current editor buffer,
including unsaved changes. The sandbox blocks scripts and network resources.
Styles in the document and embedded data images work in this view.

Browser clients of both runtimes warn before a page unload while any project has
unsaved Files buffers. Switching workspace modules, or leaving the project with
the Back button, browser Back, or a swipe-back gesture, keeps those buffers in
the tab's memory without a prompt; the project list marks the project
**Unsaved** until they are saved or discarded. The browser controls the unload
warning text and whether it appears. iOS Safari shows no unload warning, and a
tab that the system unloads in the background loses unsaved buffers.

Browser dev-server previews keep their live page and connection when switching
modules in the same workspace. Leaving the workspace or reloading the browser app
ends the connection. The server app restores its active server connection when
returning to Preview and loads the page again.

Both runtimes can start and stop preview commands. Browser Preview saves its
commands and guest port per workspace in browser storage and runs commands in
the Linux guest. Reloading the browser ends the guest process.

Reloading the browser app ends terminal and Pi processes. Workspace files and
the Linux guest disk persist separately. Guest language servers connect directly
to the editor over stdio. The browser runtime matches guest disks by directory
handle where supported, and uses a stable workspace key when a browser cannot
clone handles into IndexedDB.
See [Browser AI](browser-ai.md) for sign-in, credentials, and chat persistence.
Browser Codex device sign-in retries transient connection failures
while checking for approval in the guest. The [unkernel guide](browser-unkernel.md)
covers the Linux guest.

The standalone browser app's **New Project** action defaults to private browser
storage. Open Syntaxis directly in a browser with a writable directory picker,
such as Chrome or Edge, over HTTPS or on localhost to enable **Choose folder**.
The destination row shows the selected parent before creation. Selecting
`Projects` as the parent for `my-app` creates
`Projects/my-app` and opens that child as the workspace. The browser origin
receives a grant for the selected parent. Syntaxis mounts and saves only the
child handle for the project, and the browser may ask to renew access when the
project is reopened from **Recent projects**. Clearing site data removes
private projects and saved handles. Creating a private project asks the browser
for persistent storage, but the browser decides whether to grant it. Without it,
storage pressure or Safari's policy for sites left unused can evict private
projects. Push to a Git remote, or use **Download ZIP** in the project's menu
under **Recent projects**, to keep a copy elsewhere. The ZIP holds saved files up
to 8 MiB each and 32 MiB in total; it skips `.git` and `node_modules`, so it
does not replace a push for history. Projects created on the device remain in their
local folders. Private browser-storage projects save catalog metadata and
reacquire their OPFS directory by project name instead of storing an OPFS handle
in IndexedDB. This keeps them reopenable in browsers that cannot clone file
system handles into IndexedDB. Picked device folders still rely on a saved handle
in browsers that provide the directory picker.

The browser's Recent Projects icons come from cached project images and technology
markers. The browser refreshes this metadata in the background when you open a
project. Home uses the local cache, and Recents keeps project initials when an
image is unavailable. The browser does not scan projects for language percentages.

Recent projects reopen the last visited module. **Open Workspace** lists
projects removed from Recent. Select a saved project
and open it to add it back to **Recent projects**. **Open folder** saves the
selected folder's handle and reuses its project entry if it was already saved.
After reload or browser restart, choose **Reconnect folder** if the browser
requires renewed permission. **Delete…** opens the same removal dialog as the
server app. **Remove workspace** hides the entry and preserves its files and
workspace link.
Select **Also delete project files** and slide to confirm to delete the project
folder and clear its Linux guest disk, editor session, and AI drafts. For device
folders, this requires a browser that supports deleting a picked folder through
its handle and grants write access. Close any Linux terminal for that project
in another tab before deleting its files.

**Open Workspace** offers **Choose ZIP archive** beside the saved list, including
when the writable directory picker is available. If the browser rejects a
protected folder, choose a project subfolder or import a ZIP of the source files.
When the writable picker is unavailable, the **New Project** destination row
also offers ZIP import. Importing creates a named project in private browser
storage and adds it to **Recent projects**.

## Rules for changes

1. Identify the app and adapter before debugging. Do not confuse a `web` compilation
   target with the standalone browser app.
2. Inspect port capabilities in `module-*` and composition in each runtime. Shared
   UI edits need both runtimes considered, even when only one reported the bug.
3. Preserve separation: browser keys must not use server auth, and the browser must
   not quietly call a server to provide a missing native feature.
4. Keep unsupported features explicit. The browser's Linux guest is not a native
   host: its workspace mount has no links or persistent POSIX permissions, and
   guest networking only reaches what the configured Wisp relay allows.
5. Follow the validation approval rule in root `AGENTS.md`. Do not interpret a task
   rename or documentation update as permission to launch services or run QA.

## Android and Termux

`apps/Android` is an experimental native Android WebView connection coordinator, not a third
workspace implementation. A paired Termux backend at `127.0.0.1:8787` is required
before opening either local or remote projects. An optional HTTPS server is added
through onboarding or Recent projects → Add Remote. The shared home page merges
recents with explicit source labels and routes each entry to its owning backend.
Creation and cloning default to Local, with a destination checkbox only when a
remote is configured. There is no native top toolbar.

Integration is supplied through the optional `AndroidShellPort` in the remote
adapter. The standalone-browser composition never supplies this port. Android's
origin-restricted, main-frame-only message listener exposes metadata and fixed
navigation actions; it never exposes credentials or shell execution. The shared
`/new-project` and `/clone-project` routes also work in ordinary server sessions.
Remote servers need the matching shared UI integration for destination switching.

The server UI's legacy WebSocket URL shim activates only when the Android shell's
native `SyntaxisAndroid` message bridge is present. It expands root-relative socket
URLs for older WebViews on both Local and Remote connections. Ordinary server
browser sessions retain the native `WebSocket` constructor; the standalone browser
app does not load this shim.

The Android-targeted server reports a Local/Termux runtime identity explicitly
from its compilation target. Desktop backends with Mise advertise
`ManagedToolchains`; Android does not. Managed templates, runtime tool maintenance,
and managed LSPs are unavailable there. Local users create empty projects and run
Termux-installed tools in the terminal. Shared UI features remain capability gated.

The launcher preserves release authentication and binds loopback. A random app
pairing token is passed to the fixed launcher through Termux's explicit execution
service. On Android only, `/auth/android-session` exchanges a valid bearer token
for an HttpOnly session cookie. No local password entry or authentication bypass
is needed. Existing password hashes are retained; fresh ones are generated.
The APK stores its token privately; Termux stores the paired token under
`~/.config/syntaxis`. Remote passwords are used for HTTPS login and not persisted;
remote cookies remain separate from local cookies and Pi credentials.

Projects stay under Termux `~/Projects`, state under `~/.local/state/syntaxis`, and
Pi credentials stay in Termux's usual paths. There is no file synchronization or
credential sharing with a remote server. The installer verifies checksums,
installs a private Pi version, and activates versioned releases through a symlink.
The saved updater can fetch the latest stable or an explicitly selected GitHub
release, automatically select the ABI, and verify the installer and archive.
Komi Store can update the APK; Termux backend updates remain a separate explicit
step. Updates and rollback require a stopped backend and preserve user data. Existing
desktop/server and standalone-browser launch commands remain unchanged.

ARM64 is the primary backend target, with best-effort support for older ARMv7
devices. Remote editing and Local login were confirmed before the integrated-home
update. Device verification is still pending for the new onboarding and broader
Local workflows. See [Android setup, releases, and acceptance](../apps/Android/README.md).

## Launch commands

| Command | Meaning |
| --- | --- |
| `just serve-server [host] [port]` | Server-backed web development; loopback defaults, no debug login on loopback |
| `just serve-browser [host] [port]` | Standalone browser development with a local Wisp relay on loopback |
| `just serve-lan [port] [host]` | LAN debug server; configured password required, otherwise warns and bypasses login; defaults to all IPv4 interfaces |
| `just serve-server-platform [platform] [host] [port]` | Explicit advanced server-backed Dioxus platform selection |
| `just serve-desktop`, `just serve-mobile` | Existing server-package desktop/mobile launch targets |

`just server`, `just browser`, and `just lan` are aliases for the corresponding
`serve-*` recipes. Use the explicit names in documentation and automation.
Dioxus's `web` platform selects a compilation target. The package selects the runtime.

`serve-browser` starts a local Wisp relay for guest networking and an isolated
preview host for guest HTTP servers. Browser sessions opened on loopback use
these by default. Both stop when the dev server exits.

`serve-lan` explicitly enables login when `SYNTAXIS_PASSWORD_HASH` is nonempty,
even if the environment requests an auth bypass. An invalid configured hash fails
startup; it does not fall back to password-free access. Without a hash, it disables
debug login and prints a warning. When UFW is installed, it uses sudo to open the
TCP port temporarily and removes its rule on exit; an existing matching allow
rule is preserved. A private network is not an authorization boundary:
any reachable device can access files and execute commands as the server user.
Bind a specific LAN address when possible, do not forward this port publicly, and
use authenticated deployment for untrusted networks. Release builds continue to
ignore `SYNTAXIS_AUTH_DISABLED`. See [Security](security.md).

## Browser deployment

The standalone browser app can be deployed on Vercel with
`apps/browser` as the project root and access to source files outside that root
enabled. Its build script provisions Rust/WASM and Dioxus CLI, builds the browser
JavaScript bundles, and stages `apps/browser/dist`. See the
[browser deployment instructions](../apps/browser/README.md#deploy-on-vercel).
Unkernel requires JSPI and cross-origin isolation. Vercel and `serve-browser`
both send COOP `same-origin` and COEP `require-corp`. Configure equivalent
headers on other hosts. The terminal reports an error when the browser or
deployment lacks this support.

Guest networking defaults off on builds without a deployment relay. The browser settings cog on Home and in workspaces stores a Wisp relay choice
in the browser. A workspace's `.syntaxis/unkernel.json` cannot select a relay,
so a cloned repository cannot redirect guest traffic. Clearing the browser
setting restores the launcher default. Deployments that configure
a separately hosted demo relay give visitors guest networking by default.
The local and demo relays use the same
[reviewed Pi provider hosts](../services/wisp/provider-hosts.mjs). Review this
list on each [Pi upgrade](pi-maintenance.md#browser-relay-provider-coverage).
Static hosting serves the default Git and optional Node.js, Python and Pi
package archives. Guest package managers and HTTPS Git remotes use the
configured relay for network requests. The local and demo relays allow HTTPS
Git remotes through GitHub, GitLab.com, Bitbucket Cloud, Codeberg, and Azure
Repos (`dev.azure.com`). SSH remotes and self-hosted Git domains need a custom
relay.
The Vercel build injects Web Analytics only into the browser deployment artifact
when `VERCEL=1`; enable Web Analytics in that Vercel project's dashboard.
Ordinary browser builds and the server app have no analytics integration.

## Browser Git

**Open Git URL** uses the same destination row. It defaults to private browser
storage. Choosing a parent folder directs the clone to a new child in that
folder. Recent projects stores the child handle.

Home and workspace settings provide Git Connection. The Git toolbar also
keeps Connection in the synchronization button's menu;
Add remote remains the default when no remote exists. Connection configures the
browser identity and network credentials separately from the server runtime.
Vercel deployments route GitHub HTTPS toolbar traffic through a same-origin
Smart HTTP relay by default. A configured trusted proxy overrides it. Other Git
hosts and ordinary static builds use direct HTTPS with CORS or a trusted proxy.
See the [GitHub relay documentation](../apps/browser/README.md#github-relay)
for credentials and push limits.
Staged and unstaged text changes show line counts against HEAD and the index,
respectively; binary changes have no text line counts.

Browser commits support amending HEAD, including message-only amendments, while
preserving the original author. Native commit hooks and commit signing are not
supported, so skip-validation and signing controls are unavailable. Amending
published commits rewrites history; browser Git does not support force pushes.
