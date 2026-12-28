# Project task runner for Dioxus + Rust.
#
# Common usage:
#   just
#   just install
#   just serve-server
#   just serve-browser
#   just serve-lan
#   just server
#   just browser
#   just lan
#   just serve-desktop
#   just check
#   just ci
#   just update
#   just lighthouse
#   just docker-dev
#   just docker-prod
#   just dx doctor
#
# Override defaults:
#   just serve-server 127.0.0.1 3000
#   just build web release
#   just test "my_test_name"

set shell := ["bash", "-euo", "pipefail", "-c"]
set dotenv-load

# -----------------------------------------------------------------------------
# Configuration
# -----------------------------------------------------------------------------

default_platform := env("DX_PLATFORM", "web")
default_host := env("DX_HOST", "127.0.0.1")
default_port := env("DX_PORT", "8080")
docker_repository := env("SYNTAXIS_DOCKER_REPOSITORY", "ghcr.io/katawaredev/syntaxis")

# -----------------------------------------------------------------------------
# Help
# -----------------------------------------------------------------------------

[default]
help:
    @just --list --unsorted

# -----------------------------------------------------------------------------
# Installation
# -----------------------------------------------------------------------------

# Install the Rust components and target required for Dioxus web development.
install-rust:
    #!/usr/bin/env bash
    set -euo pipefail
    if ! command -v rustup >/dev/null 2>&1; then
        echo "rustup is required. Install it from https://rustup.rs, reopen your shell, then run just install again." >&2
        exit 1
    fi
    rustup toolchain install "$(bash scripts/dev-tool-version.sh rust)" \
        --profile minimal --component clippy,rust-analyzer,rust-src,rustfmt \
        --target wasm32-unknown-unknown

# Install or update cargo-binstall to the configured version.
install-binstall: install-rust
    #!/usr/bin/env bash
    set -euo pipefail

    binstall_version="$(bash scripts/dev-tool-version.sh cargo-binstall)"
    if command -v cargo-binstall >/dev/null 2>&1 && [[ "$(cargo-binstall -V)" == "$binstall_version" ]]; then
        echo "cargo-binstall is already installed"
    else
        cargo install cargo-binstall --locked --version "$binstall_version"
    fi

# Install the Dioxus CLI.
install-dx: install-binstall
    cargo binstall --no-confirm --locked "dioxus-cli@$(bash scripts/dev-tool-version.sh cargo:dioxus-cli)"

# Install optional high-value Rust development tools.
install-goodies: install-binstall
    #!/usr/bin/env bash
    set -euo pipefail
    packages=()
    for tool in cargo-nextest cargo-machete cargo-deny cargo-edit cargo-expand; do
        packages+=("$tool@$(bash scripts/dev-tool-version.sh "cargo:$tool")")
    done
    cargo binstall --no-confirm --locked "${packages[@]}"

# Install project Git hooks using the pinned Lefthook npm binary; no sudo needed.
install-lefthook:
    bunx --package "lefthook@$(bash scripts/dev-tool-version.sh lefthook)" lefthook install

# Install all project development tooling.
install: install-rust install-dx install-goodies install-lefthook install-lighthouse
    @echo
    @echo "Development tooling installed."
    @echo "Run 'just doctor' to verify the environment."

# Update the Cargo-installed development tools.
update-tools: install-binstall
    #!/usr/bin/env bash
    set -euo pipefail
    packages=()
    for tool in dioxus-cli cargo-nextest cargo-machete cargo-deny cargo-edit cargo-expand; do
        packages+=("$tool@$(bash scripts/dev-tool-version.sh "cargo:$tool")")
    done
    cargo binstall --no-confirm --locked --force "${packages[@]}"
    just install-lefthook

# Install the pinned Lighthouse CI dependency.
install-lighthouse:
    bun install

# Install JavaScript dependencies used by generated browser/Rust assets.
install-js:
    bun scripts/ensure-js-deps.mjs

# Build the terminal bundle when its sources or pinned packages changed.
build-terminal: install-js
    bun run build:terminal

# Build the browser-local Linux bridge when its sources or pinned packages changed.
build-browser-terminal: install-js
    bun run build:browser-terminal

# Build the browser-local ZIP archive bundle when its sources or pinned packages changed.
build-browser-archive: install-js
    bun run build:browser-archive

# Build the browser-local Git bundle.
build-browser-git: install-js
    bun run build:browser-git

# Build the CodeMirror editor bundle when its sources or pinned packages changed.
build-editor: install-js
    bun run build:editor

# Generate Pi settings metadata from the pinned coding-agent package.
build-pi-settings: install-js
    bun run generate:pi-settings

# Server development needs no Linux guest, browser Git or archive bundles.
build-server-assets: build-editor build-terminal build-pi-settings

# The browser terminal build also prepares the shared xterm renderer.
build-browser-assets: build-editor build-browser-terminal build-browser-archive build-browser-git

# Build both products for workspace checks and release comparisons.
build-assets: build-browser-assets build-pi-settings

build-browser-ai: install-js
    bun run build:browser-ai

# -----------------------------------------------------------------------------
# Environment inspection
# -----------------------------------------------------------------------------

# Verify the Rust and Dioxus development environment.
doctor:
    @echo "== Rust toolchain =="
    rustup show active-toolchain
    rustc --version
    cargo --version
    @echo
    @echo "== Installed compilation targets =="
    rustup target list --installed
    @echo
    @echo "== Dioxus =="
    dx --version
    dx doctor

# Print versions of all managed tools.
versions:
    #!/usr/bin/env bash
    set -euo pipefail

    commands=(
        rustup
        rustc
        cargo
        dx
        cargo-binstall
        cargo-nextest
        cargo-machete
        cargo-deny
        cargo-upgrade
        cargo-expand
    )

    for command in "${commands[@]}"; do
        if command -v "$command" >/dev/null 2>&1; then
            printf '%-20s ' "$command"
            if [[ "$command" == cargo-binstall ]]; then
                "$command" -V
            else
                "$command" --version 2>/dev/null | head -n 1 || echo "installed"
            fi
        else
            printf '%-20s %s\n' "$command" "not installed"
        fi
    done

# Interactively update mise tools plus Bun and Cargo dependencies.
# Mise tool pins are bumped to the selected latest versions in mise.toml.
# Use `just update latest` to allow new major dependency versions and rewrite manifests.
update mode="compatible":
    #!/usr/bin/env bash
    set -euo pipefail

    mode="{{ mode }}"
    if [[ "$mode" != "compatible" && "$mode" != "latest" ]]; then
        echo "Expected 'compatible' or 'latest', got: $mode" >&2
        exit 2
    fi

    if [[ "$mode" == "latest" ]] && ! cargo upgrade --version >/dev/null 2>&1; then
        echo "Latest Cargo upgrades require cargo-edit." >&2
        echo "Install it with: just install-goodies" >&2
        exit 1
    fi

    echo "== mise tools =="
    mise upgrade --local --bump --interactive

    echo
    echo "== Bun dependencies =="
    if [[ "$mode" == "latest" ]]; then
        bun update --interactive --latest
    else
        bun update --interactive
    fi

    echo
    if [[ "$mode" == "latest" ]]; then
        echo "== Cargo dependencies (latest versions) =="
        cargo upgrade --dry-run --incompatible allow --pinned allow
        echo
        read -r -p "Rewrite Cargo.toml files and update Cargo.lock? [y/N] " answer
        if [[ "$answer" =~ ^[Yy]$ ]]; then
            cargo upgrade --incompatible allow --pinned allow
        fi
    else
        echo "== Cargo dependencies (within Cargo.toml constraints) =="
        cargo update --dry-run
        echo
        read -r -p "Apply these Cargo.lock updates? [y/N] " answer
        if [[ "$answer" =~ ^[Yy]$ ]]; then
            cargo update
        fi
    fi

# -----------------------------------------------------------------------------
# Dioxus development
# -----------------------------------------------------------------------------

# Generate an Argon2id PHC hash for SYNTAXIS_PASSWORD_HASH.
auth-password:
    cargo run --quiet --package syntaxis-server --no-default-features --features server -- hash-password

# Start the server-backed app for a specific Dioxus platform (not a runtime selector).
serve-server-platform platform=default_platform host=default_host port=default_port: build-server-assets
    #!/usr/bin/env bash
    set -euo pipefail
    host="{{ host }}"
    if [[ "$host" == "127.0.0.1" || "$host" == "localhost" || "$host" == "::1" ]]; then
        export SYNTAXIS_AUTH_DISABLED=true
    else
        export SYNTAXIS_AUTH_DISABLED=false
    fi
    dx serve --package syntaxis-server \
        --platform "{{ platform }}" \
        --addr "$host" \
        --port "{{ port }}"

# Start the server-backed web app; loopback debug access needs no password.
serve-server host=default_host port=default_port: (serve-server-platform "web" host port)

# Short alias for the server-backed web app.
server host=default_host port=default_port: (serve-server host port)

# Start the browser-only development server.
serve-browser host=default_host port=default_port: build-browser-assets
    exec node scripts/serve-browser.mjs "{{ host }}" "{{ port }}"

# Short alias for the browser-only development server.
browser host=default_host port=default_port: (serve-browser host port)

# Start the desktop development server.
serve-desktop: build-server-assets
    dx serve --package syntaxis-server --platform desktop

# Start the mobile development server.
serve-mobile: build-server-assets
    dx serve --package syntaxis-server --platform mobile

# Server-backed LAN development; use the configured password or warn and bypass debug login.
serve-lan port=default_port host="0.0.0.0": build-server-assets
    #!/usr/bin/env bash
    set -euo pipefail

    if [[ -n "${SYNTAXIS_PASSWORD_HASH:-}" ]]; then
        export SYNTAXIS_AUTH_DISABLED=false
        echo "LAN debug server on {{ host }}:{{ port }}; configured password required." >&2
    else
        export SYNTAXIS_AUTH_DISABLED=true
        echo "WARNING: No SYNTAXIS_PASSWORD_HASH set; password-free debug server on {{ host }}:{{ port }}." >&2
        echo "Anyone who can reach it has workspace and shell access. Use only a trusted LAN; no public forwarding." >&2
    fi

    if command -v ufw >/dev/null 2>&1; then
        # Preserve a matching rule that was already present before this invocation.
        existing_rules=$(sudo ufw show added)
        if [[ "$existing_rules" != *"ufw allow {{ port }}/tcp"* ]]; then
            cleanup() {
                sudo ufw delete allow "{{ port }}/tcp" >/dev/null 2>&1 || true
            }
            sudo ufw allow "{{ port }}/tcp"
            trap cleanup EXIT
        fi
    fi

    dx serve --package syntaxis-server \
        --platform web \
        --addr "{{ host }}" \
        --port "{{ port }}"

# Short alias for the LAN debug server.
lan port=default_port host="0.0.0.0": (serve-lan port host)

# Build the project.
#
# Examples:
#   just build
#   just build desktop
# just build web release
build platform=default_platform profile="debug": build-server-assets
    #!/usr/bin/env bash
    set -euo pipefail

    args=(build --package syntaxis-server --platform "{{ platform }}")

    if [[ "{{ profile }}" == "release" ]]; then
        args+=(--release)
    elif [[ "{{ profile }}" != "debug" ]]; then
        echo "Unknown profile: {{ profile }}" >&2
        echo "Expected 'debug' or 'release'." >&2
        exit 2
    fi

    dx "${args[@]}"

# Build an optimized release.
release platform=default_platform: build-server-assets
    dx build --package syntaxis-server --platform "{{ platform }}" --release

# Build both web applications in release mode and report raw/gzip/Brotli WASM sizes.
bundle-report: build-assets
    dx build --package syntaxis-server --platform web --release --locked --debug-symbols false
    dx build --package syntaxis-browser --platform web --release --locked --debug-symbols false
    bun scripts/report-bundle-sizes.mjs release

# Build both web clients and fail when their release WASM exceeds the checked-in budgets.
bundle-check: build-assets
    dx build --package syntaxis-server --platform web --release --locked --debug-symbols false
    dx build --package syntaxis-browser --platform web --release --locked --debug-symbols false
    bun scripts/report-bundle-sizes.mjs release --check

# Build the production web app and run repeatable local Lighthouse audits.
lighthouse:
    #!/usr/bin/env bash
    set -euo pipefail

    if [[ ! -x node_modules/.bin/lhci ]]; then
        bun install
    fi

    bun run lighthouse

# Open the most recent locally collected Lighthouse report.
lighthouse-open:
    bun run lighthouse:open

# -----------------------------------------------------------------------------
# Docker
# -----------------------------------------------------------------------------

# Print the root package version used for Docker image tags.
[private]
docker-version:
    @cargo metadata --no-deps --format-version 1 \
        | bun -e 'const metadata = JSON.parse(await Bun.stdin.text()); console.log(metadata.packages.find((pkg) => pkg.name === "syntaxis-server").version);'

# Build a Docker target and tag production with the Cargo package version.
docker-build target="production":
    #!/usr/bin/env bash
    set -euo pipefail

    target="{{ target }}"
    if [[ "$target" != "development" && "$target" != "production" ]]; then
        echo "Expected 'development' or 'production', got: $target" >&2
        exit 2
    fi

    docker="${DOCKER:-docker}"
    platform="${PLATFORM:-linux/amd64}"
    version="$(just docker-version)"
    tags=(-t "syntaxis:${target}")

    if [[ "$target" == "production" ]]; then
        tags+=(
            -t "{{ docker_repository }}:${version}"
            -t "{{ docker_repository }}:latest"
        )
    fi

    "$docker" build \
        --platform "$platform" \
        --target "$target" \
        --file Dockerfile \
        "${tags[@]}" \
        .

# Build and start the hot-reloading development container.
docker-dev port=default_port:
    #!/usr/bin/env bash
    set -euo pipefail

    docker="${DOCKER:-docker}"
    export SYNTAXIS_DEV_PORT="{{ port }}"

    if "$docker" compose version >/dev/null 2>&1; then
        compose=("$docker" compose)
    elif command -v docker-compose >/dev/null 2>&1; then
        compose=(docker-compose)
    else
        echo "Docker Compose is required." >&2
        exit 1
    fi

    mkdir -p data/dev-home
    "${compose[@]}" up --detach --build
    echo "Development server: http://localhost:{{ port }}"
    echo "Follow logs with: ${compose[*]} logs --follow syntaxis"

# Stop and remove the development Compose containers.
docker-dev-stop:
    #!/usr/bin/env bash
    set -euo pipefail

    docker="${DOCKER:-docker}"
    if "$docker" compose version >/dev/null 2>&1; then
        "$docker" compose down
    elif command -v docker-compose >/dev/null 2>&1; then
        docker-compose down
    else
        echo "Docker Compose is required." >&2
        exit 1
    fi

# Build and run the production image locally.
docker-prod port=default_port:
    #!/usr/bin/env bash
    set -euo pipefail

    docker="${DOCKER:-docker}"
    container="syntaxis-prod-test"
    version="$(just docker-version)"
    image="{{ docker_repository }}:${version}"
    host_home="${HOST_HOME:-${HOME}}"
    host_projects="${HOST_PROJECTS:-${HOME}/Projects}"
    data_dir="${DATA:-./data}/prod-home"

    if [[ -z "${SYNTAXIS_PASSWORD_HASH:-}" ]]; then
        echo "SYNTAXIS_PASSWORD_HASH is required; run 'just auth-password' first." >&2
        exit 1
    fi

    if "$docker" container inspect "$container" >/dev/null 2>&1; then
        echo "Container '$container' already exists." >&2
        echo "Stop it with: just docker-prod-stop" >&2
        exit 1
    fi

    just docker-build production
    mkdir -p "$data_dir"

    "$docker" run --detach --rm \
        --name "$container" \
        --user "$(id -u):$(id -g)" \
        --publish "127.0.0.1:{{ port }}:8080" \
        --env HOME=/home/dev \
        --env SHELL=/bin/bash \
        --env SYNTAXIS_PROJECTS_ROOT=/Projects \
        --env SYNTAXIS_PASSWORD_HASH \
        --env SYNTAXIS_API_TOKEN="${SYNTAXIS_API_TOKEN:-}" \
        --env SYNTAXIS_PREVIEW_ORIGIN="${SYNTAXIS_PREVIEW_ORIGIN:-}" \
        --env VERCEL_OIDC_TOKEN="${VERCEL_OIDC_TOKEN:-}" \
        --volume "$data_dir:/home/dev" \
        --volume "$host_home/.ssh:/home/dev/.ssh:ro" \
        --volume "$host_home/.gnupg:/home/dev/.gnupg" \
        --volume "$host_projects:/Projects" \
        "$image"

    echo "Production server: http://localhost:{{ port }}"
    echo "Follow logs with: $docker logs --follow $container"

# Stop the local production test container.
docker-prod-stop:
    #!/usr/bin/env bash
    set -euo pipefail

    docker="${DOCKER:-docker}"
    container="syntaxis-prod-test"

    if "$docker" container inspect "$container" >/dev/null 2>&1; then
        "$docker" stop --time 10 "$container"
    else
        echo "Container '$container' is not running."
    fi

# Run Dioxus checks for one explicit build platform.
dx-check platform=default_platform: build-assets
    #!/usr/bin/env bash
    set -euo pipefail

    case "{{ platform }}" in
        web)
            dx check --package syntaxis-server "--{{ platform }}"
            dx build --package syntaxis-browser --platform "{{ platform }}" --debug-symbols false
            ;;
        server | desktop)
            dx check --package syntaxis-server "--{{ platform }}"
            ;;
        *)
            echo "Dioxus check supports web, server, or desktop; got '{{ platform }}'." >&2
            exit 2
            ;;
    esac

# Format Rust, RSX, JavaScript, CSS, and JSON source.
format:
    cargo fmt --all
    bun run format:web

# Check formatting without modifying files.
format-check:
    cargo fmt --all -- --check
    bun run format:web:check

# Preview and remove ignored build artifacts while preserving local configuration.
clean:
    #!/usr/bin/env bash
    set -euo pipefail

    exclusions=(
        -e ".env"
        -e ".env.*"
        -e ".envrc"
        -e ".direnv/"
        -e "*.local"
        -e "*.local.*"
    )

    echo "The following ignored files and directories will be removed:"
    git clean -ndX "${exclusions[@]}"
    echo

    read -r -p "Continue? [y/N] " answer
    if [[ "$answer" =~ ^[Yy]$ ]]; then
        git clean -fdX "${exclusions[@]}"
    fi

# Escape hatch for arbitrary Dioxus CLI commands.
#
# Examples:
#   just dx doctor
#   just dx config
# just dx build --platform web --release
dx *args:
    dx {{ args }}

# -----------------------------------------------------------------------------
# Code quality
# -----------------------------------------------------------------------------

# Run the project's strict Clippy configuration with warnings treated as errors.
clippy platform=default_platform: build-assets
    cargo clippy \
        --workspace \
        --all-targets \
        --no-default-features \
        --features "{{ platform }}" \
        -- -D warnings

# Lint authored JavaScript with Oxlint.
lint-web:
    bun run lint:web

# Run all language-specific lint gates.
lint platform=default_platform: (clippy platform) lint-web

# Enforce shared-module dependency direction and composition-root ownership.
architecture:
    bash scripts/check-architecture.sh

# Run tests using cargo-nextest. The filter remains the first argument for convenience.
test filter="" platform=default_platform: build-assets
    #!/usr/bin/env bash
    set -euo pipefail

    if ! cargo nextest --version >/dev/null 2>&1; then
        echo "cargo-nextest is not installed." >&2
        echo "Run: just install-goodies" >&2
        exit 1
    fi

    args=(
        nextest run
        --workspace
        --no-tests pass
        --no-default-features
        --features "{{ platform }}"
    )
    if [[ -n "{{ filter }}" ]]; then
        args+=("{{ filter }}")
    fi

    cargo "${args[@]}"

# Run standard Cargo tests, including doctests, for one build platform.
test-cargo platform=default_platform: build-assets
    cargo test \
        --workspace \
        --no-default-features \
        --features "{{ platform }}"

# Run authored JavaScript and browser-harness unit tests.
test-web: build-assets
    bun run test:web

# Run doctests, which cargo-nextest does not replace.
test-doc platform=default_platform: build-assets
    #!/usr/bin/env bash
    set -euo pipefail

    if cargo metadata --no-deps --format-version 1 2>/dev/null | grep -q '"lib"'; then
        cargo test \
            --doc \
            --workspace \
            --no-default-features \
            --features "{{ platform }}"
    else
        echo "No library targets found; skipping doctests."
    fi

# Check dependency advisories, bans, and sources. License checks remain disabled
# until the project's policy and dependency exceptions are finalized.
deny:
    #!/usr/bin/env bash
    set -euo pipefail

    if [[ ! -f deny.toml ]]; then
        echo "deny.toml does not exist." >&2
        echo "Initialize it with: just deny-init" >&2
        exit 1
    fi

    cargo deny check advisories bans sources

# Initialize cargo-deny configuration.
deny-init:
    #!/usr/bin/env bash
    set -euo pipefail

    if [[ -e deny.toml ]]; then
        echo "deny.toml already exists; refusing to overwrite it." >&2
        exit 1
    fi

    cargo deny init

# Detect unused Cargo dependencies.
machete:
    cargo machete

# Show the project's dependency tree.
tree *args:
    cargo tree {{ args }}

# Expand Rust macros using the nightly toolchain.
expand *args:
    #!/usr/bin/env bash
    set -euo pipefail

    if ! rustup toolchain list | grep -q '^nightly'; then
        echo "The nightly toolchain is required by this recipe." >&2
        echo "Install it with: rustup toolchain install nightly" >&2
        exit 1
    fi

    cargo +nightly expand {{ args }}

# -----------------------------------------------------------------------------
# Composite workflows
# -----------------------------------------------------------------------------

# Low-resource checks: one package, no build, installs, fixes, or tests.
qa-lite package="syntaxis-module-ai":
    git diff --check HEAD -- .
    nice -n 15 cargo fmt --package {{quote(package)}} -- --check

# Optional type check. Requires cached dependencies and generated assets; not a hard memory cap.
qa-lite-check package="syntaxis-module-ai" features="":
    #!/usr/bin/env bash
    set -euo pipefail
    export CARGO_BUILD_JOBS=1 CARGO_INCREMENTAL=0 CARGO_PROFILE_DEV_DEBUG=0
    export RAYON_NUM_THREADS=1 CARGO_NET_OFFLINE=true
    args=(--frozen --lib --package {{quote(package)}})
    features={{quote(features)}}
    if [[ -n "$features" ]]; then args+=(--features "$features"); fi
    exec nice -n 15 cargo check "${args[@]}"

# Fast, non-mutating local validation for one platform.
check platform=default_platform: architecture format-check (dx-check platform) (lint platform) (test "" platform) test-web

# Full validation suitable for a manually requested CI run.
ci platform=default_platform: architecture format-check (dx-check platform) (lint platform) (test "" platform) (test-doc platform) test-web deny machete
    @echo
    @echo "All quality gates passed."

# Lazy-developer workflow: apply safe fixes, then validate one platform and its doctests.
qa platform=default_platform: architecture build-assets (fix platform) (test-doc platform)
    @echo
    @echo "All code quality gates passed."

# Keep commits responsive: generated assets, formatting, and JavaScript linting only.
# CI owns Rust compilation, Clippy, and tests.
pre-commit: build-assets
    cargo fmt --all -- --check
    bun run format:web:check
    bun run lint:web

# Apply formatting and safe lint fixes, then perform the fast validation workflow.
fix platform=default_platform: build-assets
    cargo fmt --all
    bun run format:web
    bun run lint:web:fix
    cargo clippy \
        --workspace \
        --all-targets \
        --no-default-features \
        --features "{{ platform }}" \
        --fix --allow-dirty --allow-staged
    cargo fmt --all
    just check "{{ platform }}"
