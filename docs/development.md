# Development and maintenance

This page is for contributors. Operators installing a release should use
[Getting started](getting-started.md).

Syntaxis has two Dioxus 0.7 applications with a shared UI: a server-backed app and
a standalone browser app. Both compile browser UI to WebAssembly, but only the
server-backed app uses the server's filesystem, native processes, and Pi RPC.
Read the [Runtime guide](runtimes.md) before changing runtime-sensitive behavior.
The experimental Android WebView shell uses the server app; its build and device
setup are documented in [Android](../apps/Android/README.md).

## Repository layout

The server-backed composition lives in `apps/server/src/`, and the browser-only composition in
`apps/browser/`. Both mount the same `app-shell` and feature modules.
Workspace crates separate shared types from host implementations:

- `code-editor` and `editor` — editor integration and state;
- `terminal` and `terminal-host` — terminal contracts and processes;
- `git` and `git-host` — Git types and operations;
- `agent` and `agent-host` — Pi RPC and process lifecycle;
- `workspace` and `workspace-host` — files, sessions, and workspace registry;
- `lsp-host` — language-server processes;
- `notifications` and `notifications-host` — notification support;
- `ui` — shared components.

Authored browser bridge sources live with their owners under
`crates/code-editor/bridge-src/`, `crates/runtime-web/bridge-src/`, and
`crates/runtime-browser/bridge-src/`. Their generated bundles are crate-local assets.

## Setup

The project uses [Mise](https://mise.jdx.dev/):

```bash
mise trust
mise install
mise run setup
```

Review `mise.toml` before trusting an unfamiliar checkout. It declares Rust and the WebAssembly
target, Node.js, Bun, Dioxus CLI, Just, Lefthook, quality tools, and development language servers.
Keep duplicate Rust, Node, Bun, and Dioxus versions aligned when upgrading.

Alternatively, with Rustup, the pinned Node.js and Bun versions, and Just on
`PATH`, run `just install`. It explicitly
installs the repository's Rust toolchain before building cargo-binstall, and reads
the remaining bootstrap versions from `mise.toml`. Rustup is a prerequisite, not
installed by this recipe. Hooks use the pinned Lefthook npm binary without sudo.
`just update-tools` reinstalls the configured tool versions; bump the pins first
when upgrading. Installer tests check that CI and deployment pins stay aligned.
Bun 1.4.5 is needed for the version-scoped security overrides and lockfile format;
run `mise install` after pulling a tool-version update.

Dioxus CLI 0.7.11 is an upstream CLI-only patch; the Dioxus and Manganis libraries
remain at 0.7.10. Keep every `dioxus-primitives` revision aligned on the components
repository's `v0.7` maintenance branch; its main branch targets Dioxus 0.8.
The CLI currently logs a version-mismatch diagnostic for this supported pairing;
check the command's actual exit status.

The WebAssembly build includes a C shim and requires a C/C++ toolchain and Clang. The development
container includes them. Local Mise overrides belong in ignored `mise.local.toml`.

## Common tasks

```bash
mise run serve:server   # server-backed web app, loopback
mise run serve:browser  # standalone browser app, loopback
mise run serve:lan      # LAN debug app; password if configured, warning otherwise
mise run check          # non-mutating web checks
mise run check:server   # non-mutating server checks
mise run qa             # fix and validate the web build
mise run qa:server      # fix and validate the server build
mise run ci             # complete audit
```

Use `just --list` for lower-level tasks. Run tools through `mise run` or `mise exec`; do not assume
shell activation persists between commands.

Prefer `just serve-server [host] [port]` and `just serve-browser [host] [port]`.
`just serve-browser` and its `just browser` alias omit WebAssembly debug symbols
to reduce memory use during bundling. For source-level Wasm debugging, run
`dx serve --package syntaxis-browser --platform web --cross-origin-policy --debug-symbols true`
after `just build-browser-assets`.
Use the package name to select the runtime when invoking Dioxus directly.
The `web` platform selects the same compilation target for either package.
See the [command map](runtimes.md#launch-commands) for launch recipes.

`serve-server` disables debug login on loopback and explicitly enables it on other
addresses. `just serve-lan [port] [host]` binds `0.0.0.0` by default and requires
the password when `SYNTAXIS_PASSWORD_HASH` is set (including via `.env`). Otherwise
it warns and disables debug login. Without login, all reachable clients get
workspace and shell access; use only a trusted LAN, preferably with a specific LAN
bind address. If UFW is installed, the recipe temporarily allows the TCP port
using sudo and cleans up its rule on exit, preserving existing matching rules.
Release authentication is unchanged. For example:

```bash
just serve-server                 # http://127.0.0.1:8080, server workspace
just serve-browser 127.0.0.1 8081   # separate standalone browser app
just serve-lan 8080 192.168.1.10    # substitute your own trusted LAN IP
```

## Generated assets

The launch recipes prepare the assets their app needs. For direct Cargo or
Dioxus builds, run the matching recipe first.

| Recipe | What it prepares |
| --- | --- |
| `just build-server-assets` | CodeMirror, xterm and server Pi settings |
| `just build-browser-assets` | CodeMirror, xterm, Linux guest and toolchains, ZIP import and Git |
| `just build-assets` | Both sets for workspace checks and release comparisons |

The server Pi settings generator reads the pinned Pi package and writes `crates/runtime-remote/src/ai/generated_settings.rs`. It validates every
curated setting and setter on each run and hashes only the extracted metadata, so unrelated Pi
documentation changes do not churn the generated Rust file. Runtime capability checks are per setter,
not tied to Pi's version number.

The pre-commit task refreshes generated assets and checks formatting. Compilation and tests remain
explicit tasks and run in pull-request CI.

## Docker development

The development container expects the checkout at
`/Projects/syntaxis`. Keep the checkout in a directory called `syntaxis` directly
under `HOST_PROJECTS`. From the checkout, run this as the host user who owns it:

```bash
mkdir -p ./data/dev-home
PUID="$(id -u)" PGID="$(id -g)" \
HOST_PROJECTS="$(dirname "$PWD")" \
SYNTAXIS_PASSWORD_HASH='$argon2id$v=19$...' \
  docker compose run --build --rm --name syntaxis-dev \
  --publish 127.0.0.1:8080:8080 syntaxis just serve-server 0.0.0.0 8080
```

Substitute a complete password hash. The explicit launch command overrides the
image's default, which still calls the retired `just serve` recipe. Open
`http://localhost:8080`. Compose persists the runtime home and Cargo caches.
To authenticate Pi while the container runs:

```bash
docker exec -it syntaxis-dev pi
```

The development configuration uses an insecure local cookie. Keep the host
port bound to loopback.

## Validation

Quality tasks cover formatting, Clippy, compilation, tests, doctests, dependencies, and generated
assets. `qa` applies safe fixes; use `check` when the tree must not change.

For Rust, manifest, or build-configuration changes, run the following on a
machine with adequate resources. AI agents must obtain explicit approval first,
as required by root `AGENTS.md`.

```bash
mise run qa
mise run qa:server
```

Documentation-only changes do not require the Rust workflow.
See [Testing](testing.md) for focused commands and manual acceptance, and
[Architecture](architecture.md) for source ownership.

### WASM bundle budgets

`just bundle-check` builds both release web clients and checks their raw and Brotli-compressed
WASM sizes. `just bundle-report` prints the same measurements without enforcing limits.
These measurements exclude JavaScript, styles, and other assets.

The workspace's `wasm-release` profile uses `opt-level = "z"` with release LTO and a single
codegen unit. Dioxus selects this profile for both apps' WASM clients; the native server keeps
the normal release profile. This favors download size over execution speed, so assess interactive
performance when changing it. Compare measured artifacts before increasing
`scripts/bundle-budgets.json`; both raw and compressed sizes must fit their limits.

## Lighthouse

```bash
just lighthouse
just lighthouse-open
```

The first command builds the optimized fullstack web release, starts it on `127.0.0.1:4173`, and runs
five mobile-emulated audits. Reports are written to `lighthouse-reports/`; the second command opens
the newest report.

Local scores vary with hardware, load, and browser version. Compare repeated runs on the same machine
and prefer deployed field data.

## Updates

```bash
just update          # compatible updates
just update latest   # include major updates
```

Updates are interactive. Review the diff, align duplicate version declarations, and validate web and
server builds. Regenerate curated setting metadata when the pinned Pi package changes; deployed Pi
updates use its public SDK and per-setting capability detection.

## Releases

The release workflow uses Conventional Commits and release-please. Merging the generated release pull
request updates version files and the changelog, creates the matching GitHub release, and publishes:

```text
ghcr.io/katawaredev/syntaxis:<version>
ghcr.io/katawaredev/syntaxis:latest
```

A reusable publish workflow can recover a failed container publication from a matching version and
Git ref.

## Contributions

Keep changes focused and describe the user problem. Check interface work at both a narrow phone
viewport and a keyboard-driven desktop viewport. For host operations, consider cancellation,
bounded output, path validation, cleanup, and browser disconnects.

Update user documentation with new behavior and its limits. Do not describe implementation checks as
stronger isolation than they provide.
