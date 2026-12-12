# Runtime guide

Choose the [self-hosted app](getting-started.md) to work on a Linux machine
you control. Choose the [standalone app](../apps/browser/README.md#try-it) to
work on this device without running a Syntaxis server. Both use the same editor,
terminal renderer, Git views, previews and chat interface. The
[Android shell](#android-and-termux) connects to the server app.

| Concern | Server-backed app | Standalone browser app |
| --- | --- | --- |
| Entry point | `apps/server`, package `syntaxis-server` | `apps/browser`, package `syntaxis-browser` |
| Adapter | `crates/runtime-remote` and host crates | `crates/runtime-browser` and browser crates |
| Launch | `just serve-server` | `just serve-browser` |
| Workspace | Ordinary server directories | Browser-private storage or an explicitly selected local directory |
| Terminal | Native shell and project commands | Alpine Linux in WebAssembly with the project mounted at `/workspace` |
| Preview | HTTP and WebSocket gateway | [Guest HTTP preview](../apps/browser/README.md#linux-server-preview) on an isolated origin |
| Language servers | Native processes | Guest processes over local stdio |
| Git | Native Git | Git toolbar and native Git in the Linux guest |
| AI | Pi over RPC on the server | Pi over RPC in the project's Linux guest |
| Notifications | Server session events | Terminal and Pi events in the current tab |

## What survives a reload?

| State | Self-hosted | Standalone browser |
| --- | --- | --- |
| Saved files | On the server or mounted project volume | In this browser profile or the device folder you chose |
| Unsaved edits | Lost on reload | Lost on reload |
| Terminal and Pi processes | Can continue on the server | Stop when the tab reloads or closes |
| Pi credentials and saved chats | In the server user's Pi home | On the project's private Linux disk, even for a device folder |
| Preview | Reconnects to the active server and reloads the page | The guest stops. Saved commands and port remain. |

Switching sections or returning to Home keeps unsaved buffers in the tab.
**Unsaved** marks projects with pending edits. Save before closing the tab.
The browser controls whether you see a warning. iOS Safari does not show one,
and a browser can discard a background tab without warning.

**Files → Show HTML preview** renders the current buffer, including unsaved
edits. It allows inline styles and embedded data images and blocks scripts and
network requests. For a running app, use **Preview**. In the standalone app,
switching sections keeps the live page connected until you leave the workspace.

## Browser projects and backups

- **New Project** and **Open Git URL** default to private browser storage.
  Syntaxis asks for persistent storage, but a browser may deny the request
  or evict data. Clearing site data deletes private projects and Linux disks.
- **Choose folder** is available in browsers with a writable directory picker
  on HTTPS or localhost. Choosing `Projects` for `my-app` grants access to the
  parent. Syntaxis saves and mounts the child `Projects/my-app`. Device files
  remain on disk if you clear site data.
- **Open Workspace** lists saved projects, including those removed from Recent.
  Use **Open folder** for an existing directory or **Choose ZIP archive** to
  import files into private storage. Use **Reconnect folder** to renew access.
- **Download ZIP** in the Recent projects menu exports saved files up to 8 MiB
  each and 32 MiB total. It excludes `.git` and `node_modules`. Push to a remote
  to preserve history.
- **Remove workspace** hides the entry and keeps the files and workspace link.
  **Also delete project files** deletes the folder, Linux disk, editor session
  and AI drafts after slide confirmation. Close terminals for that project in
  other tabs first. Device folder deletion requires browser support and write
  permission.

Private projects reopen by name in the origin private file system (OPFS).
Picked folders use a saved directory handle. Linux disks are matched by
directory handle where supported, with a stable workspace key as a fallback.
See [Browser AI](browser-ai.md) for sign-in and [Linux execution](browser-unkernel.md)
for guest storage, language servers and networking.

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

Guest networking defaults off on builds without a deployment relay.
**Settings → Wisp relay** saves your choice in the browser. A workspace's
`.syntaxis/unkernel.json` cannot select a relay,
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

Use **Git Connection** in Home or workspace settings to configure your browser
Git identity and credentials. You can also open **Connection** from the Git
toolbar's sync menu. Terminal Git and the server app use separate credentials.

Vercel deployments route GitHub HTTPS toolbar traffic through a same-origin
Smart HTTP relay by default. A configured trusted proxy overrides it. Other Git
hosts and ordinary static builds use direct HTTPS with CORS or a trusted proxy.
See the [GitHub relay documentation](../apps/browser/README.md#github-relay)
for credentials and push limits.

Staged line counts compare the index with HEAD. Unstaged counts compare the
working tree with the index. Binary files have no line counts.

Browser commits support amending HEAD, including message-only amendments, while
preserving the original author. Native commit hooks and commit signing are not
supported, so skip-validation and signing controls are unavailable. Amending
published commits rewrites history; browser Git does not support force pushes.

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
