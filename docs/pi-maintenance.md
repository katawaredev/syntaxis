# Maintaining the Pi integration

For setup and supported behavior, use [Pi integration](pi-management.md) and
[Browser AI](browser-ai.md). This page records the seams to review on upgrades.

## Version and source map

Keep the Pi AI, agent-core, schema and coding-agent pins aligned in `package.json`.
Docker and Android packaging derive the CLI pin from that file. Updating the repo
does not update an existing host installation; `SYNTAXIS_PI_COMMAND` selects its
executable. Avoid changing the user's global Pi while updating project packages.
The browser terminal uses the CLI pin for its first installation in each guest.
Review the bundled Pi license in `scripts/licenses/pi.LICENSE` when changing that pin.

To exercise the repository's pinned CLI locally after `bun install`, use
`SYNTAXIS_PI_COMMAND="$PWD/node_modules/.bin/pi" just serve-server`.

| Concern | Syntaxis source |
| --- | --- |
| Server process startup and RPC | `crates/agent-host/src/lib.rs`, `protocol.rs` |
| Pi records, history and model metadata | `crates/agent-host/src/protocol_mapping.rs` |
| Host SDK resolution, auth and settings | `crates/runtime-remote/src/ai/api/server/management/` |
| Guest process RPC and session projection | `crates/runtime-browser/bridge-src/terminal/guest-pi.js`, `pi-transport.js`, `pi-mapping.js` |
| Guest provider account prompts and credential changes | `crates/runtime-browser/bridge-src/terminal/guest-pi-auth.js` |
| Essentials metadata generator | `scripts/generate-pi-settings.mjs` |

`just build-assets` rebuilds the browser bridge and generates Essentials metadata
from the installed, pinned Pi docs. The generator checks every exposed setter;
host capability detection is per setter so an older installation disables only
unsupported controls. Edit the generator, not `generated_settings.rs`.

The current pins are Pi 1.7.0. Its `setNotice(key, shown)` API controls cache misses,
cache warming, compaction costs and reasoning drops independently. The server's
Essentials controls pass both arguments and preserve the remaining notice flags.
Pi removed install telemetry; do not expose its former setting or send the former
`PI_TELEMETRY` environment variable. The browser AI panel uses the pinned
CLI build in unkernel.

The root package overrides pin patched cross-spawn 7.x and Undici 7.x releases
because upstream packages require older versions exactly. Keep Pi's Undici 8.x
dependency on its own major version. These overrides apply to this checkout's
installed dependencies; they do not rewrite code embedded in Pi's bundled CLI
or change a separately installed host CLI. Review those artifacts on each Pi update.

## Upgrade contracts

- Server startup waits for all initial RPC replies. `agent_end` ends a low-level
  run; only `agent_settled` means retries, recovery and queued work have finished.
Reference checks for the browser library bridge cover the following contracts.

- Browser instructions belong in a named transcript section. Replace/remove it
  when workspace files change without discarding tool results or adding duplicate
  updates. `finishTurn` stops at the completed 20-turn boundary.
- Browser tool schemas use `pi-schema`. Optional-null handling matters: an explicit
  nullable numeric union can coerce an invalid zero offset into null. Keep line
  bounds and atomic batch-edit limits covered by regressions.
- OpenRouter discovery keeps one cache per key, shares in-flight requests and
  preserves the last success on failure. Pi's personalization helper falls back
  to an unfiltered catalog on 401/403/404; Syntaxis intentionally reports an error.
  Picker limits and the next request must use the same account snapshot.
- Use Pi's price conversion, retain prompt tiers, and keep conditional/automatic
  router prices distinct from free models. RPC session stats expose a numeric
  total without message-level billing certainty; keep its label as an estimate.
- `durationMs` is optional on tool completion/history. Preserve recorded values;
  do not invent timings for old sessions or calls that never executed.
- Cancelling a batch must record an error result for every tool call, including
  calls that have not started, so the next provider request has a valid transcript.
- Browser library provider factories remain explicit. The native CLI manages
  supported OAuth flows in both runtimes.

Focused checks live beside the browser bridge and in `tests/pi-integration.test.js`
(public SDK, production settings mutation and Node RPC startup) and `tests/pi-settings.test.js`
(Markdown table parsing). They use isolated state and mocked providers, not user
credentials. See [Testing](testing.md) for commands and the Rust QA approval rule.

### Browser relay provider coverage

Include this review whenever you change the supported Pi version. The standalone
browser's Linux guest uses Wisp for provider traffic. The local and demo relays
share the [reviewed provider hosts](../services/wisp/provider-hosts.mjs).

1. After installing the updated locked dependencies, run
   `bun test tests/wisp-providers.test.js`. The same test runs in CI through
   `just check`. Review new and removed providers and changes to default model
   hostnames in the pinned Pi catalog.
2. Review `dist/providers/` and `dist/auth/oauth/` in the installed
   `@earendil-works/pi-ai` package for sign-in, token refresh, and model discovery
   hosts. Record exact public HTTPS hostnames the guest contacts. Authorization
   pages opened in the user's browser are outside the guest connection. Use the
   custom-relay entry for providers that require region-specific or
   deployment-specific hosts, such as Bedrock, Azure OpenAI, and Vertex AI.
3. Run the provider test again after editing the list. When deploying the public
   demo, deploy the updated Render relay explicitly, since automatic deployments
   are disabled. Check TLS through the deployed relay with the browser app's
   configured origin. This check uses no provider credentials.

   ```sh
   node scripts/check-wisp-providers.mjs wss://syntaxis-wisp.onrender.com/wisp/ \
     https://syntaxis.kataware.dev openai-codex xai
   ```

   Omit provider IDs to check every reviewed hostname. The check verifies the
   WebSocket, relay policy, and provider TLS handshake. Test OAuth completion
   and authenticated model requests separately when changing those flows.

## Deliberate boundaries

Pi Durable is a separate harness, not a coding-agent session migration. Before
adopting it, define transactional storage, cancellation, one-owner coordination
and transcript import. Keep credentials out of durable state and never replay
writes or external actions without proven idempotency. Crash tests must cover the
gap between a side effect and its checkpoint. Browser persistence cannot keep an
agent running after the tab closes.

The browser terminal installs the CLI in unkernel from a static toolchain asset.
The browser AI panel uses the same guest Pi CLI. Its provider requests use the
workspace's configured Wisp relay, and Pi stores settings and sessions on the
project's guest disk.
