# Syntaxis Browser

Syntaxis Browser runs the shared Syntaxis interface with files and tools on your
device. You can use private browser storage (OPFS) or grant access to a local
folder in a browser that supports the File System Access picker.

## Try it

1. Open [syntaxis.kataware.dev](https://syntaxis.kataware.dev) and choose
   **Browser workspace**. The file editor needs no account, server setup, or API key.
2. In **Files**, use the explorer's **New file** button to create an HTML file.
   Open it, enter `<h1>Hello from Syntaxis</h1>`, save, and switch to **Preview**.
3. In **Terminal**, choose **New terminal**, name it, and select **Create terminal**.
   The first session loads an Alpine Linux image and starts in `/workspace`.
   Run `git --version` or try
   `python3 -c 'print(6 * 7)'` to install and run Python from the app's bundled packages.

The Linux terminal needs a browser with JSPI support and a cross-origin-isolated
page. Use a current Chromium build for the terminal walkthrough. **Preview**
renders static HTML and local assets with scripts and network requests blocked.
For HTTP and WebSocket previews of a running dev server, use the
[self-hosted app](../../docs/deployment.md#application-previews).

Compare the apps in the [runtime guide](../../docs/runtimes.md), or read about
[Linux execution](../../docs/browser-unkernel.md) and [Browser AI](../../docs/browser-ai.md).

## Files, Git, and AI

- **Files.** Search and edit multiple files with separate unsaved buffers.
  The explorer hides generated folders by default. Upload individual files or
  import and export a ZIP. Imports add files without overwriting existing paths.
  Selected folder handles can be restored when the browser grants access.
- **Git.** The toolbar uses isomorphic-git on ordinary `.git` metadata. It supports
  diffs, staging, commits, history, branches, checkout, and HTTPS remotes.
  Use native Git in the Linux terminal for SSH, signing, rebase, hooks, and
  other commands outside the toolbar. Native Git uses its own credentials.
  See [GitHub relay](#github-relay) for HTTPS transport.
- **Linux.** The live `/workspace` mount includes `.git` and generated directories.
  Installed tools persist on a separate browser-private disk. Mounts lack hard
  links, symlinks, and durable POSIX permissions. For workloads that need those,
  use the guest disk. Install language servers in the guest to connect them to
  the editor. See the [unkernel guide](../../docs/browser-unkernel.md).
- **AI.** The AI panel sends your API key directly to your configured provider,
  which must permit browser requests. Panel keys and chats reset on reload.
  The optional Pi CLI in Terminal uses its own credentials and keeps its
  sessions on the guest disk. See [Browser AI](../../docs/browser-ai.md).

For coverage and device checks, see [browser acceptance](../../docs/testing.md#browser-acceptance).

## Run locally

From the repository root:

```sh
just serve-browser
```

Install the pinned tools first if needed. See [development setup](../../docs/development.md#setup).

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
