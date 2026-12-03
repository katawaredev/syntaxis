# Testing

Use the smallest check that exercises the changed behavior. Test observable
contracts, failure paths and regressions; avoid repeating derived defaults,
upstream catalog snapshots, exact documentation prose or CSS class choices.

## Automated checks

| Area | Command or location |
| --- | --- |
| Authored JavaScript, browser bridges, Pi compatibility, benchmark helpers | `bun run test:web` |
| Browser AI loop/catalog | `bun test crates/runtime-browser/bridge-src/ai` |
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

## Browser integration

Build the browser app, serve its static output on port 4174, then run:

```sh
bun run autoresearch:browser-smoke
```

Set `BROWSER_URL` for another origin and `AUTORESEARCH_BROWSER_PATH` for Chromium.
For an existing debug distribution, use `bun run autoresearch:browser-smoke:dist`.
The harness imports a ZIP into OPFS, traverses shared modules, checks editor,
preview, terminal and Git behavior, and exercises mocked AI streams/cancellation.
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
that Syntaxis discovers both listeners. CI runs the same test. Use
`AUTORESEARCH_BROWSER_PATH` to select a Chromium executable for local runs.

## Browser acceptance

Unit tests cannot establish browser permission, storage, IME or deployment behavior.
For relevant changes, exercise Chromium and available Firefox/Safari builds:

- OPFS reload persistence, quota errors, binary/Unicode paths and ZIP round-trips.
- Selected-folder grant, reconnect, revocation and OPFS fallback.
- Dirty buffers, pending saves, external/terminal edits and navigation protection.
- Unkernel cold start, terminal reconnect, command cancellation, guest disk
  persistence and editor updates from guest writes.
- Missing-JSPI and missing-isolation terminal errors, and deployed isolation headers.
- Static preview local assets and restrictive sandbox behavior.
- Git authentication/CORS failures, configured proxies, branch switches and remote
  operations; unsupported capabilities must remain unavailable.
- AI key changes, discovery failures/retry, streaming cancellation, workspace
  instructions and key/chat loss on reload.
- Narrow phone layout, soft-keyboard resizing, IME/composition and keyboard-only
  navigation. The `maximum-scale=1` viewport is an intentional Safari editor
  workaround; do not remove it merely to improve an audit score.

Preserve runtime bounds: browser handles and keys stay inside their adapters,
guest networking needs a deployment or user-configured Wisp endpoint, and file
mutations retain conflict checks and editor notifications. See [Architecture](architecture.md) and the
[runtime guide](runtimes.md) before changing those contracts.

## Unkernel acceptance

`bun run build:browser-terminal` followed by `bun run autoresearch:unkernel-smoke`
boots real Alpine in a Chromium worker under production isolation/CSP. It covers
live OPFS reads/writes, Unicode, rename/delete, change events, executable modes,
explicit link failure, interactive PTYs/reconnection, cancellation and guest disk
persistence across reload. It also checks an offline Git commit, first-use
Node.js and Python installation with argument forwarding, and the pinned Pi CLI
starting in a terminal and answering an RPC request without credentials or a relay.
The installed toolchains are checked again after reload.
`UNKERNEL_NETWORK_SMOKE=1 bun run autoresearch:unkernel-smoke` adds a temporary
loopback TLS Wisp relay as the deployment default. It exercises Alpine and npm
package downloads, cloning Syntaxis into the shared workspace, and a real JSON
language-server handshake while the browser relay preference is blank.
Only this test's self-signed relay certificate bypasses browser verification.
The harness uses network access and `openssl`; it does not send AI provider keys.
