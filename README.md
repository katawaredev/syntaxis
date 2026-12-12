# Syntaxis

**Edit and run projects from your phone.**

Syntaxis is an open-source, mobile-first development environment with a code editor, terminal, Git, app previews, and [Pi coding agent](https://pi.dev/) integration.

It has two ways to run:

- **Self-hosted:** Run Syntaxis on a Linux machine and access your existing projects, tools, and shell from your phone.
- **In your browser:** Work with local files or browser storage, with Alpine Linux, Git, and Pi running inside the browser through WebAssembly. No Syntaxis backend required.

Both use the same touch-friendly interface.

## Try it

[**Try Syntaxis in your browser**](https://syntaxis.kataware.dev) — No installation, account, or API key required for editing.

The first terminal session downloads Alpine Linux and runs it in WebAssembly. Node.js and Python install on demand. For a quick first project, try the [browser walkthrough](apps/browser/README.md#try-it).

Private projects live in this browser profile. Push to Git or use **Download ZIP** before clearing site data.

[**Self-host on Linux**](docs/getting-started.md) — Run Syntaxis using Docker Compose, mount your projects, and access them over HTTPS.

Container image: `ghcr.io/katawaredev/syntaxis`

## Screenshots

<p align="center">
  <a href="screenshots/editor.jpg"><img src="screenshots/editor.jpg" alt="Syntaxis on a phone with index.html open and Files, Terminal, Git, Preview, and AI tabs within reach" width="225" height="388"></a>
  <a href="screenshots/terminal.jpg"><img src="screenshots/terminal.jpg" alt="Terminal module with a shell session open" width="225" height="388" loading="lazy"></a>
  <a href="screenshots/git-file.jpg"><img src="screenshots/git-file.jpg" alt="Git module showing a code diff" width="225" height="388" loading="lazy"></a>
  <a href="screenshots/preview.jpg"><img src="screenshots/preview.jpg" alt="Preview module waiting for a web preview" width="225" height="388" loading="lazy"></a>
  <a href="screenshots/chat.jpg"><img src="screenshots/chat.jpg" alt="AI module showing a new chat" width="225" height="388" loading="lazy"></a>
  <a href="screenshots/home-new.jpg"><img src="screenshots/home-new.jpg" alt="New project page" width="225" height="388" loading="lazy"></a>
</p>

## Features

- **Files and editor** — Browse, search, and edit multiple files, with syntax highlighting, diffs, and optional language-server support.
- **Terminal** — Run native shells on your self-hosted machine or Alpine Linux inside the browser, with multiple terminal sessions.
- **Git** — Stage changes, review diffs, commit, and work with branches and remotes. Native Git is also available in the terminal.
- **App previews** — Run development servers and view their output without leaving the workspace.
- **AI (optional)** — Use [Pi](https://pi.dev/) with its own provider configuration, tools, and persistent chat sessions. Syntaxis does not provide models or API credits.

## Two runtimes, one interface

|           | Self-hosted                | Standalone browser                |
| --------- | -------------------------- | --------------------------------- |
| Workspace | Existing Linux directories | Local folders or browser storage  |
| Execution | Native Linux processes     | Alpine Linux via WebAssembly      |
| Terminal  | Host shell                 | Linux guest shell                 |
| Git       | Native Git                 | Git toolbar + Git in Linux        |
| Preview   | HTTP, WebSockets, HMR      | HTTP preview, no WebSocket HMR    |
| AI        | Pi on the server           | Pi inside the Linux guest         |
| Storage   | Host filesystem            | Browser storage / granted folders |

The browser runtime uses [Unkernel](docs/browser-unkernel.md) to run Linux inside a Web Worker. Project files are mounted live at `/workspace`, while installed tools and Pi sessions persist on a separate browser-managed disk.

See the [runtime comparison](docs/runtimes.md) for implementation details.

## Limitations

Syntaxis is designed for personal development, not as a replacement for a full desktop IDE.

- **Browser compatibility:** The standalone Linux terminal requires JSPI and cross-origin isolation. Current Chromium-based browsers are recommended.
- **Browser execution:** Guest networking requires a configured relay. Browser filesystems have limitations around symbolic links, permissions, and other POSIX features.
- **Previews:** Browser-hosted previews support HTTP but not WebSocket-based hot reload.
- **Self-hosting:** Designed for one trusted user. Workspaces are not isolated, and login grants access to the runtime user's shell and files.
- **IDE features:** No general extension marketplace, integrated debugger, or full desktop-class refactoring support.

See [browser limitations](apps/browser/README.md), [self-hosted features](docs/features.md), and the [security model](docs/security.md).

## Documentation

|                     |                                                                                                                 |
| ------------------- | --------------------------------------------------------------------------------------------------------------- |
| **Getting started** | [Self-hosting](docs/getting-started.md) · [Browser app](apps/browser/README.md)                                 |
| **How it works**    | [Architecture](docs/architecture.md) · [Runtimes](docs/runtimes.md) · [Browser Linux](docs/browser-unkernel.md) |
| **Configuration**   | [Deployment](docs/deployment.md) · [Pi](docs/pi-management.md) · [Security](docs/security.md)                   |
| **Development**     | [Contributing](CONTRIBUTING.md) · [Setup](docs/development.md#setup) · [Testing](docs/testing.md) · [Pi maintenance](docs/pi-maintenance.md)     |
| **Experimental**    | [Android / Termux](apps/Android/README.md)                                                                      |

[Changelog](CHANGELOG.md) · [MIT License](LICENSE)
