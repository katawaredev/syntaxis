# Syntaxis Browser

Syntaxis Browser is a standalone workspace you can open without running a
Syntaxis server. Try it at [syntaxis.kataware.dev](https://syntaxis.kataware.dev).
It shares the [self-hosted app's](../../README.md) interface, but its files and
tools run locally in your browser.

It provides the browser-compatible Syntaxis workspace experience over the
Origin Private File System (OPFS), with optional direct access to a
user-selected local folder in browsers that support the File System Access API.
Its ZIP, Git, and command tools run in browser sandboxes. The
[runtime guide](../../docs/runtimes.md) compares their capabilities with the
self-hosted app.

See [browser acceptance checks](../../docs/testing.md#browser-acceptance) for security
invariants and the recurring release checklist, and [Browser AI](../../docs/browser-ai.md)
for the AI runtime's providers, tools, and limits.
See [Unkernel browser execution](../../docs/browser-unkernel.md) for interactive Linux
terminals, package installation, language servers, persistence and opt-in networking.

## Run locally

From the repository root:

```sh
just serve-browser
```

## Build static files

```sh
just build-assets
dx build --package syntaxis-browser --platform web --release --locked --debug-symbols false
```

The static deployment output is generated under
`target/dx/syntaxis-browser/release/web/public`.
Other static hosts must send COOP `same-origin` and COEP `require-corp` to enable
the Linux worker. `just serve-browser` and the included Vercel configuration supply
these headers. JSPI support is also required; unsupported browsers show an explicit error.

## Deploy on Vercel

Create a Vercel project with `apps/browser` as its Root Directory and enable
access to source files outside that directory. The included `vercel.json` runs
`build-vercel.sh`, which builds from the Cargo workspace and copies only the
static public artifact into `apps/browser/dist` for deployment. Select **Other**
as the framework preset, keep **Build Command** as `sh build-vercel.sh` and
**Output Directory** as `dist`, and leave **Install Command** empty (the build
script installs the locked JavaScript dependencies).

The script provisions Rust using `rust-toolchain.toml`, installs the WASM target,
and compiles the pinned Dioxus CLI from `mise.toml` when a matching, runnable
CLI is unavailable. Compiling on the build host avoids the newer glibc requirement
of the upstream Linux release binaries. This adds several minutes to a cold build
and requires a native C/C++ build toolchain. It also installs the pinned Bun if needed and
builds all browser bridges, including AI. Use Node.js 26 on Vercel to build the
Alpine toolchain assets with JSPI. Tool downloads live under `target/vercel-tools`;
the first build also downloads Rust and Cargo dependencies. No server runtime or
provider API keys are needed for this build. Vercel also deploys the GitHub relay
at `/api/github-git` from the project's `api` directory.

### GitHub relay

The hosted app automatically uses its same-origin relay for GitHub HTTPS clones,
fetches, pulls and pushes from the Git toolbar. Public reads need no token. For
private repositories or pushes, save a GitHub token in **Git connection
settings** with the repository permissions required for the operation. The
relay forwards the token to GitHub and streams the response with caching
disabled. GitHub remains the remote URL in the repository.

A configured trusted proxy overrides the relay. Other Git hosts, local
development and ordinary static builds use direct HTTPS with CORS or a trusted
proxy. Vercel's [function request body limit](https://vercel.com/docs/functions/limitations#request-body-size)
applies to pushes through the relay. Large pushes can use a configured proxy
with a higher limit or native Git. The Linux terminal's networking uses the
workspace's separately configured [Wisp relay](../../docs/browser-unkernel.md#getting-started).

### Optional terminal demo relay

The terminal's **Network settings** cog accepts a visitor's own Wisp relay URL
on any browser deployment. To also offer a demo, import
[`services/wisp/render.yaml`](../../services/wisp/render.yaml) as a Blueprint in a separate
Render workspace. Keep it on the Free plan and leave that workspace without a
payment method so Render suspends service when the bandwidth allowance is exhausted.
On Render, set `WISP_ALLOWED_ORIGINS` to the exact browser site origin, such as
`https://browser.example.com`. Use a comma-separated list only if you want to
serve multiple browser origins. After Render deploys, set
`WISP_SERVICE_URL=wss://<service>.onrender.com/wisp/` in the browser project's
Vercel **Production** environment and redeploy. The Linux guest uses the demo
automatically when a visitor leaves the relay field blank. A saved custom Wisp
URL takes precedence.

The endpoint comes from the deployment environment. Other deployments get
guest networking by configuring their own relay. Your relay rejects WebSocket
connections from browser origins outside `WISP_ALLOWED_ORIGINS`. On a different
static host, run
`sh apps/browser/build-vercel.sh` with your own `WISP_SERVICE_URL`, or add
`<meta name="syntaxis-demo-wisp" content="wss://your-relay.example/wisp/">`
to the deployed HTML head.

The demo uses public HTTPS destinations on an allowlist covering GitHub,
common package registries, and the supported public API-key providers.
It shares a 16-connection limit. Render can suspend the Free service under
heavy outbound traffic, and a sleeping instance may take about a minute to
wake. Visitors can save another relay to use different destinations or avoid
the shared demo's limits.

### Vercel Web Analytics

Enable **Web Analytics** in the Vercel project dashboard and redeploy. Keep
**Automatically expose System Environment Variables** enabled so the build
receives `VERCEL=1`. Only then does `build-vercel.sh` inject Vercel's same-origin
analytics script into the staged `dist/index.html` (and refresh compressed copies).
No analytics package or shared UI code is required, and the existing CSP permits
the script without allowing inline JavaScript.

Local development, ordinary static builds, and the server app contain no analytics
integration. Self-hosters should use the ordinary static build output above;
`dist` produced on Vercel is a deployment-specific artifact containing analytics.
Running this script elsewhere without `VERCEL=1` also produces no analytics.
See the [Vercel Web Analytics setup guide](https://vercel.com/docs/analytics/quickstart).

## Current scope

- Browse a lazy, expandable file tree backed by the shared editor tree model.
- Hide bulky generated folders by default with an explicit explorer toggle.
- Open a real local directory in supporting browsers.
- Remember selected directory handles in IndexedDB and restore access when the
  browser permits it.
- Create and recursively delete files and directories.
- Copy and move files or directory trees through the shared workspace API.
- Open, edit, and save text files.
- Keep multiple text files open with independent dirty buffers and protected close/navigation.
- Preview HTML files in a sandboxed iframe with bounded local asset support.
- Upload/download files and import/export the workspace as a bounded ZIP archive.
- Run interactive Linux terminals and real command-line tools in unkernel.
- Use Git in the Linux terminal on first launch and install Node.js or Python on demand.
- Persist installed guest tools separately from the workspace.
- Connect installed Linux language servers to the shared editor through stdio.
- Configure an explicit Wisp relay for guest package downloads and networked Git.
- Detect conflicting writes using the shared Syntaxis file-version model.
- Reuse the shared CodeMirror editor, file-tree viewport, AI chrome, and terminal run menu.
- Use a real local Git repository for status, staging, commits, history, branches,
  diffs, and checkout operations.
- Detect package.json, Justfile, and Makefile commands for execution in Linux.
- Use optional BYOK AI chat with provider credentials configured under AI Settings.
- Access the shared, scrollable file explorer on desktop and mobile layouts.

The terminal starts in a live `/workspace` mount of the active browser directory,
including `.git` and generated directories. Interactive sessions retain shell state;
AI command invocations use independent shells. Linux system files and packages
persist on a separate browser-private disk. Running a bundled command such as
`node`, `npm`, `python3`, `pip3` or `pi` installs it from app assets on first use.
Pi keeps its settings and sessions on the guest disk. Configure a Wisp relay to
connect Pi to a provider or use Alpine's `sudo apk add` for other packages.
Browser directory mounts lack hard/symbolic links and durable POSIX permissions;
projects needing those can run on the guest's native disk. See the unkernel guide
for the remaining integration limits.

The browser product stores and mutates ordinary `.git` metadata through isomorphic-git.
It supports HTTPS clone, remote management, fetch, pull, publish, and push.
Vercel deployments include the GitHub relay described above. Other connections
require host CORS support or a trusted CORS proxy. Browser connection settings
and credentials are separate from the server.
The Git toolbar still lacks SSH, credential helpers, GPG signing, rebase, worktrees,
hooks, partial-hunk staging and force pushes. Native Git in the Linux terminal has
its own capabilities and credentials; no toolbar or server credentials are copied into it. AI keys
remain in memory, are configured at `/workspaces/<slug>/ai/settings/provider-accounts`, and go
directly to the selected provider, so that provider must allow browser CORS. ZIP import/export is
intentionally merge-only: existing workspace paths are never overwritten by an
import.
