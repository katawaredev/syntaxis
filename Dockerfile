# syntax=docker/dockerfile:1.7

ARG NODE_VERSION=26.14.0
ARG BUN_VERSION=1.4.5
ARG DIOXUS_VERSION=0.7.11
ARG JUST_VERSION=1.59.0
ARG RUST_VERSION=1.100.1

FROM docker.io/oven/bun:${BUN_VERSION} AS bun

# Mise is a runtime dependency of project bootstrap and tool management.
FROM docker.io/library/debian:trixie-slim AS mise

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && curl --fail --silent --show-error --location https://mise.run \
    --output /tmp/install-mise.sh \
    && MISE_INSTALL_PATH=/usr/local/bin/mise sh /tmp/install-mise.sh \
    && rm /tmp/install-mise.sh \
    && rm -rf /var/lib/apt/lists/*

FROM docker.io/library/node:${NODE_VERSION}-trixie AS development

ARG DIOXUS_VERSION
ARG JUST_VERSION
ARG RUST_VERSION

ENV DEBIAN_FRONTEND=noninteractive \
    CARGO_HOME=/usr/local/cargo \
    RUSTUP_HOME=/usr/local/rustup \
    RUSTUP_PERMIT_COPY_RENAME=1 \
    CC_wasm32_unknown_unknown=clang
ENV PATH="${CARGO_HOME}/bin:${PATH}"

COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
COPY --from=mise /usr/local/bin/mise /usr/local/bin/mise

RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt/lists,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends \
    bash \
    build-essential \
    ca-certificates \
    clang \
    curl \
    git \
    gnupg \
    libicu76 \
    openssh-client \
    pkg-config \
    ripgrep \
    rustup \
    tini

RUN rustup set profile minimal \
    && rustup default "${RUST_VERSION}" \
    && rustup component add --toolchain "${RUST_VERSION}" \
    clippy rust-analyzer rust-src rustfmt \
    && rustup target add --toolchain "${RUST_VERSION}" wasm32-unknown-unknown \
    && cargo install --locked --version "${DIOXUS_VERSION}" dioxus-cli \
    && cargo install --locked --version "${JUST_VERSION}" just

COPY package.json /tmp/syntaxis-package.json

RUN PI_VERSION="$(node --print 'require("/tmp/syntaxis-package.json").devDependencies["@earendil-works/pi-coding-agent"]')" \
    && npm install --global --prefix /opt/syntaxis-pi \
    "@earendil-works/pi-coding-agent@${PI_VERSION}" \
    && npm cache clean --force \
    && for binary in cargo dx just rustc rustdoc rustfmt rustup; do \
    ln -s "/usr/local/cargo/bin/${binary}" "/usr/local/bin/${binary}"; \
    done

RUN usermod --login dev --home /home/dev --move-home node \
    && groupmod --new-name dev node \
    && mkdir -p /Projects /home/dev/.cargo/git /home/dev/.cargo/registry \
    && printf '\n# Activate project-local Mise tools.\neval "$(/usr/local/bin/mise activate bash)"\n' \
    >> /home/dev/.bashrc \
    && chown -R dev:dev \
    /Projects \
    /home/dev/.cargo \
    /usr/local/cargo \
    /usr/local/rustup

ENV HOME=/home/dev \
    SHELL=/bin/bash \
    CARGO_HOME=/home/dev/.cargo \
    NPM_CONFIG_PREFIX=/home/dev/.local \
    PI_CODING_AGENT_DIR=/home/dev/.pi/agent \
    SYNTAXIS_PI_COMMAND=/home/dev/.local/bin/pi
ENV PATH="${CARGO_HOME}/bin:/usr/local/cargo/bin:${PATH}"
ENV PATH="${HOME}/.local/share/mise/shims:${HOME}/.local/bin:${PATH}"

USER dev
WORKDIR /Projects/syntaxis

EXPOSE 8080 5173

COPY --chmod=755 docker-entrypoint.sh /usr/local/bin/docker-entrypoint

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/docker-entrypoint"]
CMD ["just", "serve", "web", "0.0.0.0", "8080"]

FROM development AS build

USER root
WORKDIR /build

RUN mkdir /build-output && chown dev:dev /build /build-output

COPY --chown=dev:dev package.json bun.lock ./

USER dev

RUN --mount=type=cache,id=syntaxis-bun,target=/home/dev/.bun/install/cache,uid=1000,gid=1000 \
    bun install --frozen-lockfile

COPY --chown=dev:dev . .

RUN bun run build:editor \
    && bun run build:terminal \
    && bun run generate:pi-settings \
    && mkdir -p apps/server/assets \
    && touch apps/server/assets/tailwind.css

RUN --mount=type=cache,id=syntaxis-cargo-registry,target=/home/dev/.cargo/registry,uid=1000,gid=1000 \
    --mount=type=cache,id=syntaxis-cargo-git,target=/home/dev/.cargo/git,uid=1000,gid=1000 \
    --mount=type=cache,id=syntaxis-target,target=/build/target,uid=1000,gid=1000 \
    rm -rf target/dx/syntaxis-server/release/web/public \
    && dx build --package syntaxis-server --platform web --release --locked --debug-symbols false \
    && cp -a target/dx/syntaxis-server/release/web/. /build-output/

FROM docker.io/library/node:${NODE_VERSION}-trixie-slim AS production

ENV DEBIAN_FRONTEND=noninteractive

# The production image is also the trusted workspace runtime. Keep GCC and the native build tools so
# a checked-out Syntaxis workspace can run `mise run qa` after Mise installs its project toolchain.
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt/lists,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends \
    bash \
    build-essential \
    ca-certificates \
    clang \
    curl \
    git \
    gnupg \
    libicu76 \
    openssh-client \
    ripgrep \
    tini

COPY --from=build /build/package.json /tmp/syntaxis-package.json

RUN PI_VERSION="$(node --print 'require("/tmp/syntaxis-package.json").devDependencies["@earendil-works/pi-coding-agent"]')" \
    && npm install --global --prefix /opt/syntaxis-pi \
    "@earendil-works/pi-coding-agent@${PI_VERSION}" \
    && npm cache clean --force

RUN usermod --login dev --home /home/dev --move-home node \
    && groupmod --new-name dev node \
    && mkdir -p /app /Projects \
    && printf '\n# Activate project-local Mise tools.\neval "$(/usr/local/bin/mise activate bash)"\n' \
    >> /home/dev/.bashrc \
    && chown dev:dev /app /Projects

COPY --from=build --chown=dev:dev /build-output /app
COPY --from=mise /usr/local/bin/mise /usr/local/bin/mise
COPY --chmod=755 docker-entrypoint.sh /usr/local/bin/docker-entrypoint

ENV HOME=/home/dev \
    SHELL=/bin/bash \
    IP=0.0.0.0 \
    PORT=8080 \
    NPM_CONFIG_PREFIX=/home/dev/.local \
    PI_CODING_AGENT_DIR=/home/dev/.pi/agent \
    SYNTAXIS_PI_COMMAND=/home/dev/.local/bin/pi \
    SYNTAXIS_PROJECTS_ROOT=/Projects
ENV PATH="${HOME}/.local/share/mise/shims:${HOME}/.local/bin:${PATH}"

USER dev
WORKDIR /Projects

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD curl --fail --silent --show-error "http://127.0.0.1:${PORT:-8080}/health" >/dev/null || exit 1

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/docker-entrypoint"]
CMD ["/app/server"]
