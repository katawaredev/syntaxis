# Unkernel browser execution

`apps/browser` uses the pinned `unkernel` SDK to run Alpine Linux inside a Web
Worker. It powers the standalone browser terminal, browser language servers,
and the AI panel's shell tool.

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

To download other packages, use package registries, or run remote Git commands
from the terminal, open the cog in the browser terminal toolbar. Enter your
trusted Wisp relay's `wss://` URL, save, and reload. The browser remembers the
choice across workspaces on this site. A saved blank URL uses the site's demo
relay when the site has configured one. Otherwise it turns guest networking off.

The browser falls back to the workspace's `.syntaxis/unkernel.json` until a
relay preference has been saved locally. Workspace configurations can
contain both a relay and a memory setting:

```json
{
  "wisp": "wss://your-trusted-relay.example/wisp/",
  "memoryMiB": 512
}
```

Both fields are optional. `memoryMiB` accepts 128–2048; the default is 512 with
256/128 MiB allocation fallbacks. The configuration is limited to 8 KiB and rejects
unknown fields. Relay URLs use `wss://` and exclude embedded credentials.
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
may also acquire tools; these use the same explicitly configured guest network.

## Files and persistence

The workspace remains authoritative in OPFS or the user-selected local directory.
The adapter exports it over local 9p/vsock; no whole-workspace snapshot or Syntaxis
server is involved. Writes commit through File System Access and publish workspace
events to the editor and Git cache. Dirty buffers and pending saves retain the
existing conflict checks. `.git`, `node_modules` and generated directories are
writable. Cancellation retains completed writes; it is not a workspace rollback.

Linux system files and installed packages live on a separate persistent ext4 data
disk backed by IndexedDB, outside the workspace file tree. An IndexedDB registry identifies each directory with
`isSameEntry`, avoiding collisions between equally named folders. A browser lock
prevents two tabs from opening the same guest disk. Switching the active directory
flushes/stops the previous guest when the next operation acquires a kernel.
Workspace ZIP export does not include installed packages or the guest disk.
Clearing site data removes guest state. Browser quota/eviction and abrupt shutdown
still apply; disk persistence does not preserve running processes across reload.

Browser directory handles cannot represent symbolic/hard links, ownership or
native POSIX permissions. Link creation fails explicitly. Guest permission bits
on the mount are session-local metadata; they do not change host permissions and
reset after reload. OPFS file moves use native `move()` where supported; other
moves use copy/remove and are not atomic. File handles may become unavailable if
another actor deletes their underlying entry. Workloads requiring full POSIX
semantics should use `/home/user` on the guest disk; those files are not yet exposed
in the editor. In particular, ordinary npm installs may need links that the shared
directory cannot provide. Global packages on the guest disk can use native links.

## AI and language servers

Run `pi` in the browser terminal to start the real Pi coding agent in
`/workspace`. On first use, the terminal installs the repository's pinned
Pi package and Node.js if needed from the app's toolchain assets. The command
forwards its arguments and uses Pi's native terminal interface. Run `pi --version`
to check the installation or `syntaxis-install pi` to install ahead of time.
Pi and its own settings, credentials and sessions persist on the guest disk.
Set up providers inside Pi. Provider requests require guest networking, and
OAuth support depends on the provider's login flow reaching the guest.
Scripts and tools running as the guest user can access the CLI's saved credentials.

Pi's browser libraries and in-memory provider keys remain separate from Linux.
Its `bash` tool uses the same guest, with a new shell per invocation, a 120-second
execution timeout and 2 MiB per output stream. The built-in chat keeps its own
sessions and sends its provider keys directly from the browser to the provider.

Install language-server executables on the guest PATH, then retry the editor's
language service. Supported definitions reuse the shared editor catalog. JSON-RPC
travels directly over process pipes, with bounded Content-Length framing and no
WebSocket/server hop. Up to four language servers can run. Installation is explicit;
the adapter does not run project-provided install scripts automatically.

The Git toolbar continues to use isomorphic-git and its own browser credentials;
native Git can operate on the same `.git` directory from a terminal. Guest changes
invalidate toolbar caches. Vercel's [GitHub relay](../apps/browser/README.md#github-relay)
handles the toolbar's GitHub traffic. Guest commands such as `git clone` and
`apk add` use the deployment or user-configured Wisp relay. The Preview panel
renders sandboxed static HTML. Use the [server app's preview gateway](deployment.md#application-previews)
for HTTP and WebSocket access to running dev servers.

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
