# Unkernel browser execution

`apps/browser` uses the pinned `unkernel` SDK to run Alpine Linux inside a Web
Worker. It powers the standalone browser terminal, browser language servers,
and the native Pi agent in the AI panel.

## Getting started

Open a workspace in the [browser demo](https://syntaxis.kataware.dev) or run
`just serve-browser` from a configured checkout. Create a terminal to load the
kernel and Alpine image from the app's own assets. The terminal
allows up to two minutes for a cold connection. Commands start in `/workspace`,
a live mount of the directory used by the editor and Git toolbar.
Normal shell syntax, interactive stdin, resize, Ctrl-C and concurrent terminals
are available. Up to sixteen terminals can be open. Navigation detaches the UI;
the processes continue while the page and its worker remain alive.

Type `help` in a browser terminal for a quick guide to bundled tools, networking,
and workspace limits. Use `command help` for shell built-ins or `syntaxis-help`
to print the browser guide from a script or another shell.

Git is installed when the guest first starts. Local commands such as
`git status`, `git diff` and `git commit` work without guest networking.
Use larger toolchains directly:

```sh
node -e 'console.log(process.version)'
python3 -c 'print("hello")'
```

When a bundled command such as `node`, `npm`, `npx`, `python3` or `pip3`
is missing, its first invocation installs the toolchain and runs that command
with the original arguments. The app serves each toolchain as a ZIP of Alpine
packages and signed indexes. Installation uses a temporary read-only mount and
requires no relay. Installed binaries take precedence and persist for that
workspace. You can preinstall a bundle with `syntaxis-install node` or
`syntaxis-install python`.

The Terminal's **Run command** menu reads project scripts and targets when it
opens. It detects JavaScript package scripts, Just and Make targets, and common
Cargo and Django commands at the workspace root. Each selection opens its own
terminal with that command. Package managers and build tools outside the
bundled toolchains need to be installed in the guest.

When opened on loopback, `just serve-browser` supplies a local Wisp relay for
package downloads and remote Git commands. It allows the same public HTTPS
destinations as the hosted demo, including Alpine, npm, PyPI, GitHub,
GitLab.com, Bitbucket Cloud, Codeberg, and Azure Repos (`dev.azure.com`).
Guest Git remotes use HTTPS; SSH remotes and self-hosted Git domains need a
custom relay.
To use a different relay, open **Settings → Wisp relay**, enter its `wss://` URL,
save, and reload. The browser remembers the choice across workspaces on this
site. Clearing it restores the local development or hosted default. A bare
deployment relay URL uses `/wisp/`. Relay URLs use `wss://` and exclude embedded
credentials.

A workspace's `.syntaxis/unkernel.json` can set the guest memory:

```json
{
  "memoryMiB": 512
}
```

`memoryMiB` is optional and accepts 128–2048; the default is 512 with 256/128 MiB
allocation fallbacks. The configuration is limited to 8 KiB and rejects unknown
fields. A `wisp` field is ignored: a cloned repository could otherwise route
guest traffic through a relay of its choice, so only **Settings** or the
deployment chooses the relay.
Guest networking is off by default on deployments without a demo relay.
A relay forwards guest traffic and sees destinations
and unencrypted traffic; HTTPS remains encrypted between the guest and destination.
The default unkernel.dev relay is not assumed to accept Syntaxis's origin.

With a configured relay, for example:

```sh
sudo apk add jq
sudo apk add nodejs npm
git clone https://github.com/katawaredev/syntaxis.git
```

Alpine's image starts with its main package repository. Some packages require
enabling its matching community repository. Upstream's bundled command helpers
may also acquire tools through the guest's relay.

## Files and persistence

From Home, choose **New Project** and enter a project name. The server and browser
share the template catalog. Unavailable starters appear disabled in their runtime.
Empty, Node.js, Rust, and Dioxus can generate project files without guest
networking. Rust and Dioxus use source templates.
Alpine's Cargo failed to start under the browser guest's default memory
configuration during testing.

The Python, Go, .NET Console, Blazor, ASP.NET Core API, and .NET Aspire starters can
install their Alpine toolchains with a configured Wisp relay.
Bun, Django, Vite, Vite+, React, Vue, shadcn/ui, SvelteKit, SolidStart, Next.js,
Astro, Nuxt, TanStack Start, React Router, Hono, Cloudflare Workers, Expo, and Tauri
also use guest networking during scaffolding. Initializers that need native
filesystem semantics run on the guest disk and copy their project files into
the workspace. Install project dependencies separately from scaffolding.
If a starter download fails, check the relay in **Settings → Wisp relay**.
**Retry setup** is available in the creation dialog while it remains open. Package installs that need links can run on the guest
disk using the terminal or in a local checkout. Expo and Tauri generate source
projects for use with the appropriate mobile or desktop toolchain. The Aspire
starter generates a solution with an AppHost, Blazor app, and API. It uses the
upstream default without container-backed Redis.

The workspace remains authoritative in OPFS or the user-selected local directory.
The adapter exports it over local 9p/vsock; no whole-workspace snapshot or Syntaxis
server is involved. Writes commit through File System Access and publish workspace
events to the editor and Git cache. Dirty buffers and pending saves retain the
existing conflict checks. `.git`, `node_modules` and generated directories are
writable. Cancellation retains completed writes; it is not a workspace rollback.

Every guest write passes File System Access an exact copy of its bytes. Safari's
`FileSystemWritableFileStream.write()` stores the whole buffer behind a typed
array and ignores the array's offset, so a 9p message view would also write
its protocol header. Files written from the guest by Safari before this fix
can begin with binary bytes before the expected content. Restore them from Git,
remove the leading bytes in the editor, or recreate them from the terminal.

Linux system files and installed packages live on a separate persistent ext4 data
disk backed by IndexedDB, outside the workspace file tree. An IndexedDB registry identifies each directory with
`isSameEntry`, avoiding collisions between equally named folders. Browsers that
cannot store directory handles in IndexedDB, such as some Safari versions, use a
disk name derived from the stable workspace ID instead. A browser lock
prevents two tabs from opening the same guest disk. Switching the active directory
flushes/stops the previous guest when the next operation acquires a kernel.
The guest disk is not part of the workspace files; copying or pushing the
project does not include installed packages or guest-disk state.
On Home, confirming **Delete files and remove** stops this project's guest if it is
running in the current tab and clears its persistent disk. A guest in another
tab must close before deletion can proceed.
Clearing site data removes guest state. Browser quota/eviction and abrupt shutdown
still apply; disk persistence does not preserve running processes across reload.
When the browser cannot save the Linux disk, for example because storage is full,
new terminals start with a warning. Changes made after that point are lost on reload.

Browser directory handles cannot represent symbolic/hard links, ownership or
native POSIX permissions. Link creation fails explicitly. Guest permission bits
on the mount are session-local metadata; they do not change host permissions and
reset after reload. Moves in the guest mount and in the Files explorer use the
browser's native `move()` where supported; other moves copy and then remove, and
are not atomic. File handles may become unavailable if
another actor deletes their underlying entry. Workloads requiring full POSIX
semantics should use `/home/user` on the guest disk; those files are outside the
editor. Global packages on the guest disk can use native links.

Git keeps executable and symbolic link modes in its index, not in browser
storage. The Git toolbar preserves those modes when it checks out, stages, or
unstages files. Like Git with `core.symlinks=false`, it checks out a link as a
regular file that contains the target path. To change a mode, run
`git update-index --chmod=+x <path>` with native Git in the terminal.

When a project has `/workspace/package.json`, Syntaxis mounts a directory from
that project's Linux disk at `/workspace/node_modules`. Run the initial install
from the browser Terminal, even if the project already has dependencies on the
device. This lets npm create executable links and choose native packages for
Alpine Linux on ARM64. The device's installed dependencies stay on the device.

```sh
cd /workspace
npm install
npm run dev -- --host 127.0.0.1
```

The Linux installation persists across reloads. Syntaxis restores the mount the
next time the guest opens. If you first create the root `package.json` in an
already open terminal, run `syntaxis-node-deps` before installing. The mount
covers root `node_modules` only. Layouts that need symlinks elsewhere in the
project require a POSIX filesystem, such as the self-hosted runtime.

Registry downloads need guest networking. The browser Terminal sets npm's
default to four sockets per origin to match the bundled relay's capacity.
In **Preview → Settings**, save the start command and guest port, then select
**Start**. Use **Connect** for a server you already started in Terminal.
The `serve-browser` launcher configures the local preview host. See
[Linux server preview](../apps/browser/README.md#linux-server-preview) for live
servers and serving a build directory.

## AI and language servers

Open **AI** to chat with guest Pi, or run `pi` in the browser terminal. Pi runs in the same
Linux workspace as the editor and uses the bundled Node.js and Pi toolchains.
Use **AI → Settings → Provider accounts** to connect providers from the shared UI.
See [Browser AI](browser-ai.md) for subscription login, session persistence, and
guest credentials.

Install language-server executables on the guest PATH, then retry the editor's
language service. Supported definitions reuse the shared editor catalog. JSON-RPC
travels directly over process pipes, with bounded Content-Length framing and no
WebSocket/server hop. Up to four language servers can run. Installation is explicit;
the adapter does not run project-provided install scripts automatically.

The Git toolbar continues to use isomorphic-git and its own browser credentials;
native Git can operate on the same `.git` directory from a terminal. Guest changes
invalidate toolbar caches. Vercel's [GitHub relay](../apps/browser/README.md#github-relay)
handles the toolbar's GitHub traffic. Guest commands such as `git clone` and
`apk add` use the development, deployment, or user-configured Wisp relay.
With an [isolated preview origin](../apps/browser/README.md#linux-server-preview),
**Preview** connects to a guest HTTP server through vsock, with guest networking
disabled or enabled. The page stays connected when switching modules within the
workspace. The [server app's preview gateway](deployment.md#application-previews)
also supports WebSockets, HMR, and shared links.

## Hosting and maintenance

Build with `bun run build:browser-terminal`. The builder downloads Alpine through
the SDK's release-specific size/SHA-256 verification, then stages its image, SDK,
workers, kernel, toolchains and license notices together in a Manganis folder
asset. A cold build uses Node.js with JSPI to boot the pinned Alpine image and
resolve package dependencies against its stable branch's signed repository
indexes. The package archives and indexes come from Alpine's official mirrors.
The Pi archive is built from the repository's locked JavaScript dependencies.
Refer to [Alpine aports](https://gitlab.alpinelinux.org/alpine/aports) for the build
recipes and source references for packages in each archive. Hosts need correct
JavaScript/Wasm MIME types and HTTP byte ranges for the image, plus a secure
context, JSPI and cross-origin isolation:

```text
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

The browser Vercel configuration allows `wss:` for explicitly configured relays;
other hosts need the equivalent CSP. Missing JSPI or isolation is an explicit
error, rather than a fallback to a different execution model. The SDK uses MIT;
the distributed kernel and bundled components have GPL/other upstream licenses.
Retain the staged notices and corresponding upstream sources when redistributing.

See [testing](testing.md#unkernel-acceptance) for the real Chromium harness.
Legacy Wasmer sources and their separate comparison build remain available for
regression/reference work but are not staged or loaded by the application.
