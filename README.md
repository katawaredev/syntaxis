# Syntaxis

**Edit and run projects from your phone.** Syntaxis puts a code editor, terminal,
Git, and app previews in a browser UI designed for touch. Self-host it on Linux
to edit projects in place and run commands on that machine. Syntaxis also
supports the optional [Pi coding agent](docs/pi-management.md).

## Try it

- **[Open the browser demo](https://syntaxis.kataware.dev).** In a supported
  browser, choose **Open Workspace** to edit a project in place and run commands
  like `git status` in the browser's Linux terminal. The same folder appears
  there at `/workspace`. Choose **New Project** with the **Empty** starter to
  try it with private browser storage. Editing needs no account or API key.
  [Browser walkthrough](apps/browser/README.md#try-it)
- **[Self-host on Linux](docs/getting-started.md).** Run the Docker Compose
  deployment behind HTTPS and mount your existing projects. The image is
  `ghcr.io/katawaredev/syntaxis`.

<img src="screenshots/editor.jpg" alt="Syntaxis on a phone with index.html open and Files, Terminal, Git, Preview, and AI tabs within reach" width="300">

## What runs where

Both apps share the same interface. The standalone app runs its tools on your
device without a Syntaxis server.

| Feature | Self-hosted server | Standalone browser |
| --- | --- | --- |
| Files | Existing directories on the server | Browser storage or a local folder you grant access to in a supporting browser |
| Terminal and Git | Native shells and Git, using the runtime user's tools and credentials | Git toolbar and Alpine Linux terminals with Git included and Node.js and Python on demand |
| Preview | HTTP and WebSocket proxy to a development server | Optional [guest HTTP preview](apps/browser/README.md#linux-server-preview) |
| Optional AI | Pi over RPC, with Pi's saved sessions and provider configuration | Native Pi in the Linux guest, with per-project settings and saved sessions. |

The Linux terminal in the standalone app requires JavaScript Promise Integration
(JSPI) and cross-origin isolation. Its separate guest disk keeps installed tools
and can run the full Pi CLI. See the [browser guide](apps/browser/README.md) and
[runtime comparison](docs/runtimes.md).

Self-hosted Syntaxis is designed for one trusted user. Login grants shell access
with the runtime user's permissions, and workspaces share that account.
Read the [security model](docs/security.md) before exposing the server.

## Documentation

- **Self-hosting** · [Getting started](docs/getting-started.md) ·
  [Features and limitations](docs/features.md) · [Deployment and preview DNS](docs/deployment.md) ·
  [Pi setup](docs/pi-management.md)
- **Standalone browser** · [Browser app](apps/browser/README.md) ·
  [Linux execution](docs/browser-unkernel.md) · [Browser AI](docs/browser-ai.md)
- **Android** · [Experimental Termux and remote setup](apps/Android/README.md)
- **Contributing** · [Development](docs/development.md) · [Architecture](docs/architecture.md) ·
  [Testing](docs/testing.md) · [Pi maintenance](docs/pi-maintenance.md)
- [Changelog](CHANGELOG.md) · [MIT License](LICENSE)
