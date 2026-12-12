# Getting started

Syntaxis has two ways to run:

- **Try it now:** [Open Syntaxis Browser](https://syntaxis.kataware.dev) or read
  the [browser walkthrough](../apps/browser/README.md#try-it). It runs without a
  server and can save to browser storage or a local folder in supported browsers.
  Editing needs no account or API key; the Linux terminal and AI need a browser
  with JSPI and cross-origin isolation.
- **Self-host:** Follow this guide to run Syntaxis on Linux with Docker Compose.
  The server works with projects mounted into its Linux runtime and is intended
  for one trusted user. Read the [security model](security.md) before exposing it
  to a network.

## Requirements

- Docker Engine with the Compose plugin
- A domain and HTTPS reverse proxy
- A host user with read/write access to your projects and the directory where
  you will keep the container's persistent home

The examples use `code.example.com`, `/home/dev/Projects`, and UID/GID `1000`.
Replace them with your own values.

## 1. Download the deployment files

```bash
git clone https://github.com/katawaredev/syntaxis.git
cd syntaxis
```

The Compose file pulls the published image. The checkout supplies the deployment
files.

## 2. Generate a password hash

```bash
docker run --rm -it \
  --entrypoint /app/server \
  ghcr.io/katawaredev/syntaxis:latest \
  hash-password
```

The command prints an Argon2id hash beginning with `$argon2id$`. It does not
print the password.

## 3. Configure the deployment

Create `.env` beside `docker-compose.prod.yml`:

```dotenv
SYNTAXIS_PASSWORD_HASH='$argon2id$v=19$...complete-hash...'
HOST_PROJECTS=/home/dev/Projects
HOST_HOME=/home/dev
PUID=1000
PGID=1000
SYNTAXIS_BIND=127.0.0.1
SYNTAXIS_PORT=8080
DATA=./data
```

Keep the hash in single quotes so its `$` characters remain literal. Do not
commit `.env`.

Run this as the host user whose UID and GID you set in `.env`. Use `id -u` and
`id -g` to find those IDs.

```bash
mkdir -p /home/dev/Projects ./data/syntaxis/home
```

If you changed `DATA`, create `syntaxis/home` under that path. Creating this
directory before starting Compose gives the non-root container user a writable
home for Pi, tools, and workspace state.

`HOST_PROJECTS` is mounted read/write at `/Projects`. By default, Compose
also mounts your host's `.ssh` read-only and `.gnupg` read/write. To reuse
those directories, make sure they exist under `HOST_HOME`. To keep credentials
separate, remove both mount entries from `docker-compose.prod.yml` before
starting and configure Git credentials inside the persistent container home.

## 4. Start Syntaxis

```bash
docker compose -f docker-compose.prod.yml pull
docker compose -f docker-compose.prod.yml up -d
```

Check the service:

```bash
docker compose -f docker-compose.prod.yml ps
curl --fail http://127.0.0.1:8080/health
```

## 5. Add HTTPS

Keep Syntaxis bound to loopback and route your public hostname through an HTTPS
reverse proxy. A minimal host-installed Caddy configuration is:

```caddyfile
code.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

The proxy must support WebSockets. Do not expose the production service as plain
HTTP; its login cookie is intended for HTTPS.

See [Deployment](deployment.md) for containerized Caddy and public preview setup.

## 6. Open a project

Visit `https://code.example.com`, sign in, then choose:

- **Open Workspace** to register an existing directory below `/Projects`.
- **Open Git URL** to clone a repository.
- **New Project** to run a scaffold command in a terminal.

Registering a folder does not copy it. Removing a workspace keeps its files
unless you explicitly choose to delete them.

For projects without a Mise configuration, **Bootstrap** can infer and install
a toolchain and language servers. Review the proposal before installing tools.

## Optional AI setup

Pi is included in the image. Open **AI → Settings → Provider accounts** in a
workspace and choose a provider. You can also sign in from the container:

```bash
docker exec -it syntaxis pi
```

In Pi, use `/login` to sign in to a provider, or configure credentials directly.
Pi sessions and credentials are stored in the persistent container home. See
[Pi integration](pi-management.md).

## Enable application previews

When you reach Syntaxis through your HTTPS domain, both private previews and
share links need a wildcard preview domain and certificate. The gateway reuses
the Syntaxis port. Follow [Application previews](deployment.md#application-previews).

## Updating

Back up projects and persistent data, read the [changelog](../CHANGELOG.md), then run:

```bash
docker compose -f docker-compose.prod.yml pull
docker compose -f docker-compose.prod.yml up -d
```

Pin `SYNTAXIS_IMAGE` to a version tag instead of `latest` for repeatable deployments.

## Next steps

- [Features and limitations](features.md)
- [Syntaxis Browser](../apps/browser/README.md)
- [Runtime comparison](runtimes.md)
- [Deployment](deployment.md)
- [Security model](security.md)
