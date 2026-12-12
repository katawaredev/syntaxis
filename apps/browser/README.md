# Syntaxis Browser

Syntaxis Browser runs the shared Syntaxis interface with files and tools on your
device. You can use private browser storage (OPFS) or grant access to a local
folder in a browser that supports the File System Access picker.

## Try it

1. Open [syntaxis.kataware.dev](https://syntaxis.kataware.dev), choose
   **New Project**, and create an **Empty** project in browser storage.
   The file editor needs no account, server setup, or API key.
2. In **Files**, use the explorer's **New file** button to create an HTML file.
   Open it, enter `<h1>Hello from Syntaxis</h1>`, and select **Show HTML preview**.
3. In **Terminal**, choose **New terminal**, name it, and select **Create terminal**.
   The first session loads an Alpine Linux image and starts in `/workspace`.
   Run `git --version` or try
   `python3 -c 'print(6 * 7)'` to install and run Python from the app's bundled packages.

The Linux terminal needs a browser with JSPI support and a cross-origin-isolated
page. Use a current Chromium build for the terminal walkthrough. The HTML preview
in Files works without Linux and blocks scripts and network requests. To run
a web app, use [Preview with a guest HTTP server](#linux-server-preview).

**Keep a copy of your work.** Private projects belong to this browser profile
and site. Clearing site data removes them. Push to a Git remote for history, or
choose **Recent projects → Download ZIP** for a snapshot of saved files. ZIP
exports skip `.git` and `node_modules` and allow up to 8 MiB per file and 32 MiB
in total. A folder you picked on your device survives clearing site data.

Compare the apps in the [runtime guide](../../docs/runtimes.md), or read about
[Linux execution](../../docs/browser-unkernel.md) and [Browser AI](../../docs/browser-ai.md).

## Files, Git, and AI

- **Files.** Search and edit multiple files with separate unsaved buffers.
  The explorer hides generated folders by default. Upload individual files, or
  import a ZIP with **Open Workspace → Choose ZIP archive**. If a device
  folder needs permission again, choose **Reconnect folder**.
- **Git.** The toolbar uses isomorphic-git on ordinary `.git` metadata. It supports
  diffs, staging, commits, history, branches, checkout, and HTTPS remotes.
  Pull only fast-forwards; untracked files stay unless an incoming file would
  replace them. Executable and symbolic link modes recorded in Git are kept, and
  a link is checked out as a file that contains its target. Use native Git in
  the Linux terminal for SSH, signing, merges, rebase, tags, hooks, mode changes,
  and other commands outside the toolbar. Native Git uses its own credentials.
  Toolbar access tokens last until reload. See [GitHub relay](#github-relay) for
  HTTPS transport.
- **Linux.** The live `/workspace` mount includes `.git` and generated directories.
  Installed tools persist on a separate browser-private disk. Mounts lack hard
  links, symlinks, and durable POSIX permissions. For workloads that need those,
  use the guest disk. Install language servers in the guest to connect them to
  the editor. See the [unkernel guide](../../docs/browser-unkernel.md).
- **AI.** The AI panel uses the shared chat interface with native Pi in the Linux guest. Pi
  manages its own provider login, and saves sessions on the guest disk.
  See [Browser AI](../../docs/browser-ai.md).

For coverage and device checks, see [browser acceptance](../../docs/testing.md#browser-acceptance).

## Run locally

From the repository root:

```sh
just serve-browser
```

Install the pinned tools first if needed. See [development setup](../../docs/development.md#setup).
The launcher starts a local Wisp relay for the Linux terminal and project
starters. Open the app on loopback to use it automatically. The relay stops
with the dev server and uses the same HTTPS destination allowlist as the hosted
demo. A custom relay in **Settings → Wisp relay** still takes precedence.

## Build static files

```sh
just build-browser-assets
dx build --package syntaxis-browser --platform web --release --locked --debug-symbols false
```

The static deployment output is generated under
`target/dx/syntaxis-browser/release/web/public`.
Other static hosts must send COOP `same-origin` and COEP `require-corp` to enable
the Linux worker. `just serve-browser` and the included Vercel configuration supply
these headers. JSPI support is also required; unsupported browsers show an explicit error.

## Linux server preview

`just serve-browser` starts an isolated preview host on loopback. In **Preview →
Settings**, enter a start command, an optional stop command, and the guest port.
Select **Save settings**, then **Start**. Preview starts the command in the
workspace's Linux guest and gives the server up to 30 seconds to open its port.
**Stop** is available while Preview waits. It closes the
program started by Preview and then runs the optional stop command. Settings
are saved per workspace in browser storage.

The guest preview bridge connects to IPv4 loopback. A command can keep running
while Preview waits for the server. If the connection fails, Preview shows the
address it tried and recent start command output when available. Check the address
and port in that output or in Terminal. For Vite, use this as the start command:

```sh
npm run dev -- --host 127.0.0.1 --port 5173 --strictPort
```

Set **Port** to `5173` for that command. For a server you started in Terminal,
enter its port and choose **Connect**. The browser guest keeps its own Linux
dependencies, so run the initial `npm install` in Syntaxis Terminal. The page stays
connected when switching modules within the workspace. Use **Reload preview**
from the connection menu after edits. Linux preview carries HTTP. WebSocket-based
hot reload is unavailable. See
[guest dependency storage](../../docs/browser-unkernel.md#files-and-persistence).

To view built output, run your project's preview command or serve any directory
from the guest. For example, after building a static site:

```sh
python3 -m http.server 8000 --bind 127.0.0.1 --directory path/to/output
```

Connect to port `8000` in Preview. For a built SPA that needs route fallback,
use its framework's preview server, such as `npm run preview -- --host 127.0.0.1`
in a Vite project with a `preview` script.

### Custom preview host

Set `SYNTAXIS_BROWSER_PREVIEW_ORIGIN` to use an existing preview host with
`just serve-browser`. To run the preview host manually, use
`node scripts/serve-browser-preview.mjs` and use `http://127.0.0.1:4175` as the
override when the editor uses a different local origin.

For a hosted browser build, publish [the preview host files](preview-host) from
a dedicated HTTPS origin, such as `https://preview.example.com` beside
`https://ide.example.com`. Use a dedicated hostname that shares no domain-wide
cookies with the browser app. The directory has its own Vercel config and can be
deployed as a separate static project. Set
`SYNTAXIS_BROWSER_PREVIEW_ORIGIN=https://preview.example.com` when building the
browser app, and add that exact origin to `frame-src` in the **browser app's**
CSP in [`vercel.json`](vercel.json). The Vercel build stops with a message when
the CSP would block the origin, and Preview reports the same problem on other
hosts whose CSP blocks it. On other static hosts, serve the preview files
with the headers from [the preview host config](preview-host/vercel.json) and
return 404 for unhandled paths.

Preview forwards HTTP requests inside the browser over Unkernel's vsock. The
preview host serves the bootstrap and service worker. It does not receive guest
HTTP traffic. The preview frame runs on the separate origin and the connection is
limited to the selected guest port. Browsers stop an idle preview worker; the
next link or address navigation in the frame reconnects and opens the requested
page. Form posts and requests made without a navigation report that Preview
disconnected, so reload the frame. Guest pages send same-origin referrers,
which Safari needs to keep navigations connected; a page that sets
`no-referrer` reconnects on each navigation instead. Reconnect after restarting the guest. WebSockets, automatic hot reload,
browser cookies over the bridge, and shared preview links require the
[self-hosted app](../../docs/deployment.md#application-previews).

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
[Wisp relay](../../docs/browser-unkernel.md#getting-started) chosen for the guest.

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
automatically when a visitor leaves the relay field blank. A bare deployment URL
uses the relay's `/wisp/` path. A saved custom Wisp URL takes precedence and keeps
its exact path.

The endpoint comes from the deployment environment. Other deployments get
guest networking by configuring their own relay. Your relay rejects WebSocket
connections from browser origins outside `WISP_ALLOWED_ORIGINS`. On a different
static host, run
`sh apps/browser/build-vercel.sh` with your own `WISP_SERVICE_URL`, or add
`<meta name="syntaxis-demo-wisp" content="wss://your-relay.example/wisp/">`
to the deployed HTML head.

The Linux guest's demo relay allows HTTPS Git remotes at GitHub, GitLab.com,
Bitbucket Cloud, Codeberg, and Azure Repos (`dev.azure.com`). It also allows
common package registries, the shadcn registry, and
[reviewed Pi provider hosts](../../services/wisp/provider-hosts.mjs). It shares
a 16-connection limit. Render can suspend the Free service under heavy outbound
traffic, and a sleeping instance may take about a minute to wake. Visitors can
save another relay to use different destinations or avoid the shared demo's
limits.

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
