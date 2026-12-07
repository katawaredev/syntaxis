#!/bin/sh
set -eu

repository_root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
cd "$repository_root"

# Preview frames load from this origin. Fail before the long build when the
# app's CSP in vercel.json would block them.
if [ -n "${SYNTAXIS_BROWSER_PREVIEW_ORIGIN:-}" ]; then
  node --input-type=module - "$repository_root" <<'JS'
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const root = process.argv[2];
const { policiesAllowFrame } = await import(
  pathToFileURL(`${root}/crates/runtime-browser/bridge-src/terminal/frame-policy.js`).href
);
const value = process.env.SYNTAXIS_BROWSER_PREVIEW_ORIGIN;
const origin = new URL(value);
if (value !== origin.origin || origin.protocol !== 'https:') {
  console.error(
    `SYNTAXIS_BROWSER_PREVIEW_ORIGIN must be an https:// origin without a path or trailing slash, such as ${origin.origin}.`,
  );
  process.exit(1);
}
const config = JSON.parse(readFileSync(`${root}/apps/browser/vercel.json`, 'utf8'));
const policies = config.headers
  .flatMap((rule) => rule.headers)
  .filter((header) => header.key.toLowerCase() === 'content-security-policy')
  .map((header) => header.value);
if (!policiesAllowFrame(policies, origin, new URL('https://app.invalid/'))) {
  console.error(
    `apps/browser/vercel.json: add ${origin.origin} to frame-src in Content-Security-Policy so Preview can load SYNTAXIS_BROWSER_PREVIEW_ORIGIN.`,
  );
  process.exit(1);
}
JS
fi

# Vercel does not provision the repository's Rust/Dioxus toolchain.
tools_dir="$repository_root/target/vercel-tools"
mkdir -p "$tools_dir/bin"
export PATH="$tools_dir/bin:${CARGO_HOME:-$HOME/.cargo}/bin:$PATH"

if ! command -v rustup >/dev/null 2>&1; then
  curl --fail --silent --show-error --location https://sh.rustup.rs \
    --output "$tools_dir/rustup-init.sh"
  sh "$tools_dir/rustup-init.sh" -y --profile minimal --default-toolchain none --no-modify-path
fi
# rust-toolchain.toml selects the pinned version, components, and WASM target.
rustup install
rustup show active-toolchain
rustup target add wasm32-unknown-unknown

dx_version=$(bash scripts/dev-tool-version.sh cargo:dioxus-cli)
if ! command -v dx >/dev/null 2>&1 || [ "$(dx --version | awk '{print $2}')" != "$dx_version" ]; then
  # Release binaries can require a newer glibc than the Vercel build image.
  # Compile on the host so dx links against its available system libraries.
  # --force also replaces an incompatible binary left by an earlier build.
  cargo install dioxus-cli --version "=$dx_version" --locked --force \
    --root "$tools_dir"
fi
dx --version

bun_version=$(bash scripts/dev-tool-version.sh bun)
if ! command -v bun >/dev/null 2>&1 || [ "$(bun --version)" != "$bun_version" ]; then
  export BUN_INSTALL="$tools_dir/bun"
  curl --fail --silent --show-error --location https://bun.sh/install \
    --output "$tools_dir/install-bun.sh"
  bash "$tools_dir/install-bun.sh" "bun-v$bun_version"
  export PATH="$BUN_INSTALL/bin:$PATH"
fi

bun scripts/ensure-js-deps.mjs
bun run build:editor
bun run build:browser-archive
bun run build:browser-git
bun run build:browser-terminal

dx build \
  --package syntaxis-browser \
  --platform web \
  --release \
  --locked \
  --debug-symbols false

browser_output="$repository_root/apps/browser/dist"
rm -rf "$browser_output"
mkdir -p "$browser_output"
cp -R "$repository_root/target/dx/syntaxis-browser/release/web/public/." "$browser_output/"

# Advertise each optional service only when its deployment config enables it.
if [ "${VERCEL:-}" = "1" ] || [ -n "${WISP_SERVICE_URL:-}" ]; then
  node --input-type=module - "$browser_output" <<'JS'
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { brotliCompressSync, gzipSync } from 'node:zlib';

const index = join(process.argv[2], 'index.html');
const html = readFileSync(index, 'utf8');
if (!html.includes('</head>')) {
  throw new Error('Cannot configure deployment services: index.html has no closing head tag');
}
const head = [];
if (process.env.VERCEL === '1') {
  head.push(
    '<meta name="syntaxis-github-git">',
    '<script defer src="/_vercel/insights/script.js"></script>',
  );
}
if (process.env.WISP_SERVICE_URL) {
  const relay = new URL(process.env.WISP_SERVICE_URL);
  if (relay.href.length > 2048 || relay.protocol !== 'wss:' || relay.username || relay.password || relay.href.includes('#') || relay.href.includes(',')) {
    throw new Error('WISP_SERVICE_URL must be one wss:// endpoint without credentials or a fragment');
  }
  const escaped = relay.href.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
  head.push(`<meta name="syntaxis-demo-wisp" content="${escaped}">`);
}
const output = html.replace('</head>', () => [...head, '</head>'].join('\n'));
writeFileSync(index, output);
// Dioxus may emit compressed copies; keep them consistent with the staged HTML.
for (const [extension, compress] of [['br', brotliCompressSync], ['gz', gzipSync]]) {
  if (existsSync(`${index}.${extension}`)) {
    writeFileSync(`${index}.${extension}`, compress(Buffer.from(output)));
  }
}
JS
fi
