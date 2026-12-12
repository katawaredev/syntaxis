# Testing

Use the smallest check that exercises the changed behavior. Test observable
contracts, failure paths and regressions; avoid repeating derived defaults,
upstream catalog snapshots, exact documentation prose or CSS class choices.

## Automated checks

| Area | Command or location |
| --- | --- |
| Authored JavaScript, browser bridges, Pi compatibility, benchmark helpers | `bun run test:web` |
| Pi browser library reference tests | `bun test crates/runtime-browser/bridge-src/ai` |
| Browser Linux and legacy Wasmer adapters | `bun test crates/runtime-browser/bridge-src/terminal` |
| Browser Git against a local Git remote | `bun test crates/runtime-browser/bridge-src/git` |
| Public Pi SDK and Node RPC startup | `bun test tests/pi-integration.test.js` |
| Benchmark helpers only | `bun run autoresearch:test` |
| Dependency direction and ownership | `just architecture` |
| Rust tests, checks, Clippy, formatting and doctests | `just qa` / `just qa server` |
| Release WASM budgets for both apps | `just bundle-check` |

JavaScript tests need installed dependencies, Node and Git. Pi checks use temporary
agent directories and no real credentials. Provider calls and Git HTTP transport
are mocked; Git operations still use a real local repository. Keep cross-language
serialization and runtime-boundary checks even when their fixtures are small.

Follow root `AGENTS.md`: AI agents need explicit confirmation before running the
Rust/build validation workflow, which auto-fixes code. In a container use
`mise run qa` or `mise run qa:server`; otherwise use native project tools.
Documentation-only edits do not need this workflow.

## Explorer benchmark

Run `cargo run --release -p syntaxis-editor --example explorer` on the same
machine before and after changing tree traversal. The fixture has 1,000 directories,
10,000 files, 500 changed paths and 250 ignored paths. Each mode checks the row
count, warms up once and reports the median of 15 runs. This measures native
tree projection including allocation and disposal. Browser rendering, filesystem
access and Git status collection are outside the timed section.

## Browser integration

Build the browser app, serve its static output on port 4174, then run:

```sh
bun run autoresearch:browser-smoke
```

Set `BROWSER_URL` for another origin and `AUTORESEARCH_BROWSER_PATH` for Chromium.
Use `just serve-browser` for the live development pass. For a built release
distribution, use `bun run autoresearch:browser-smoke:dist` to exercise the
static app with deployment headers.
The harness creates, reopens, and rejects a duplicate browser project, imports
a ZIP through **Open Workspace** into OPFS, traverses shared modules, checks editor,
preview, terminal and Git behavior, opens and restores a guest RPC chat, and checks project data
deletion.
It fails on unexpected browser errors or browser-local requests to Syntaxis APIs.

`bun run build:browser-legacy-terminal` followed by `bun run autoresearch:wasmer-smoke`
checks the real Wasmer SDK, worker assets, package cache, execution, bounds and
missing-isolation fallback. It downloads packages; it does not prove editor/OPFS
reconciliation or deployed headers. See [Wasmer maintenance](browser-wasmer.md#verification-and-maintenance).

Server Home/editor/Git interaction measurements use the
[performance harness](../autoresearch/README.md). Android pairing, shared-home and
packaging checks are documented in the [Android guide](../apps/Android/README.md).

## Server preview integration

On Linux with the project tools and Chromium installed, build the debug server
app and run its preview smoke test:

```sh
just build web debug
bun run autoresearch:preview-smoke
```

The test starts its own loopback server and temporary workspace. Two preview
listeners render the same counter at `0`, but only the configured listener
serves the script that makes a click change it to `1`. The test also confirms
that Syntaxis discovers both listeners and lists the fixture's npm script in
Terminal. CI runs the same test. Use
`AUTORESEARCH_BROWSER_PATH` to select a Chromium executable for local runs.

## Browser acceptance

Unit tests cannot establish browser permission, storage, IME or deployment behavior.
For relevant changes, exercise Chromium and available Firefox/Safari builds:

- OPFS reload persistence, quota errors, binary/Unicode paths and ZIP round-trips.
- Selected-folder grant, reconnect, revocation and OPFS fallback.
- Opening the same device folder twice reuses its recent entry. Removing the
  entry from recents preserves the files. Reopening it through **Open Workspace**
  restores the same recent entry.
- **Remove workspace** preserves files. Confirming **Delete files and remove**
  deletes the workspace folder and its saved browser state. For device folders,
  check write permission and verify that only the selected folder is deleted.
- New project creation using a device folder. Select a parent containing a
  sibling file, confirm only the new child opens in the editor and terminal, and
  reopen it through **Recent projects** after the browser asks for access again.
- Dirty buffers, pending saves, external/terminal edits and navigation protection.
- Unkernel cold start, terminal reconnect, command cancellation, guest disk
  persistence and editor updates from guest writes.
- Missing-JSPI and missing-isolation terminal errors, and deployed isolation headers.
- HTML preview in Files, including unsaved edits, embedded styles, and blocked
  scripts and network resources.
- Linux server preview from `just serve-browser` and on a configured hosted
  origin. Start and stop a saved command, including optional cleanup. Switch to
  Files and back and check that the page state and HTTP
  requests still work. Check module scripts, reconnect, and denial of access to
  the editor document.
- Git authentication/CORS failures, configured proxies, branch switches and remote
  operations; unsupported capabilities must remain unavailable.
- Pi RPC startup, session restoration from the guest disk, and guest notifications
  for chat runs and terminal exits while another view is open.
- Narrow phone layout, soft-keyboard resizing, IME/composition and keyboard-only
  navigation. The `maximum-scale=1` viewport is an intentional Safari editor
  workaround; do not remove it merely to improve an audit score.

Preserve runtime bounds: browser handles and keys stay inside their adapters,
guest networking needs a development, deployment, or user-configured Wisp
endpoint, and file mutations retain conflict checks and editor notifications.
See [Architecture](architecture.md) and the [runtime guide](runtimes.md) before
changing those contracts.

## Unkernel acceptance

`bun run build:browser-terminal` followed by `bun run autoresearch:unkernel-smoke`
boots real Alpine in a Chromium worker under production isolation/CSP. It covers
live OPFS reads/writes, Unicode, rename/delete, change events, executable modes,
explicit link failure, interactive PTYs/reconnection, cancellation and guest disk
persistence across reload. The harness exercises guest HTTP redirects, module
scripts and POST requests through a separate preview origin and verifies that the
guest page cannot read the editor document. It also checks an offline Git commit, first-use
Node.js and Python installation with argument forwarding, and the pinned Pi CLI
starting in a terminal and answering an RPC request without credentials or a relay.
The installed toolchains are checked again after reload.
`UNKERNEL_NETWORK_SMOKE=1 bun run autoresearch:unkernel-smoke` starts the same
loopback Wisp relay as the development launcher. It exercises Alpine and npm
package downloads, cloning Syntaxis into the shared workspace, and a real JSON
language-server handshake while the browser relay preference is blank. It starts
Pi's Codex sign-in and checks that the device-code option is available, then
cancels the flow before authentication. The harness uses network access.
