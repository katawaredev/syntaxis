#!/usr/bin/env node

import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildUnkernelAssets } from "./build-browser-unkernel.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = resolve(root, "crates/runtime-browser/bridge-src/terminal/bridge-source.js");
const outputDir = resolve(root, "crates/runtime-browser/assets");
const destination = resolve(outputDir, "browser-terminal.bundle.js");
const stamp = resolve(outputDir, "browser-terminal.bundle.stamp");
const manifest = resolve(root, "package.json");
const lockfile = resolve(root, "bun.lock");
const script = fileURLToPath(import.meta.url);
const cacheKey = createHash("sha256")
  .update("syntaxis-browser-terminal-v1\0")
  .update(readFileSync(script))
  .update(readFileSync(source))
  .update(
    readFileSync(resolve(root, "crates/runtime-browser/bridge-src/terminal/unkernel-runtime.js")),
  )
  .update(
    readFileSync(resolve(root, "crates/runtime-browser/bridge-src/terminal/guest-preview.js")),
  )
  .update(readFileSync(resolve(root, "crates/runtime-browser/bridge-src/terminal/workspace-fs.js")))
  .update(readFileSync(resolve(root, "crates/runtime-browser/bridge-src/terminal/frame-policy.js")))
  .update(
    readFileSync(resolve(root, "crates/runtime-browser/bridge-src/terminal/language-transport.js")),
  )
  .update(readFileSync(resolve(root, "crates/runtime-browser/bridge-src/terminal/toolchains.mjs")))
  .update(readFileSync(resolve(root, "crates/runtime-browser/bridge-src/terminal/guest-pi.js")))
  .update(
    readFileSync(resolve(root, "crates/runtime-browser/bridge-src/terminal/guest-pi-auth.js")),
  )
  .update(readFileSync(resolve(root, "crates/runtime-browser/bridge-src/terminal/pi-mapping.js")))
  .update(readFileSync(resolve(root, "crates/runtime-browser/bridge-src/terminal/pi-transport.js")))
  .update(
    readFileSync(resolve(root, "crates/runtime-browser/bridge-src/terminal/notifications.js")),
  )
  .update(readFileSync(resolve(root, "scripts/build-browser-unkernel.mjs")))
  .update(readFileSync(manifest))
  .update(readFileSync(lockfile))
  .digest("hex");

await buildUnkernelAssets(root);
execFileSync(process.execPath, [resolve(root, "scripts/build-terminal.mjs")], { stdio: "inherit" });
cpSync(
  resolve(root, "crates/runtime-remote/assets/terminal.bundle.js"),
  resolve(outputDir, "browser-xterm.bundle.js"),
);

if (
  existsSync(destination) &&
  existsSync(stamp) &&
  readFileSync(stamp, "utf8").trim() === cacheKey
) {
  console.log(`Browser terminal bundle is current (${cacheKey.slice(0, 12)})`);
  process.exit(0);
}

const { default: esbuild } = await import("esbuild");
mkdirSync(outputDir, { recursive: true });
const result = await esbuild.build({
  entryPoints: [source],
  bundle: true,
  format: "iife",
  outfile: destination,
  platform: "browser",
  target: "es2020",
  minify: true,
  sourcemap: false,
  logLevel: "info",
});

if (result.errors.length > 0) process.exit(1);

writeFileSync(stamp, `${cacheKey}\n`);
console.log(`Built browser Linux bridge (${cacheKey.slice(0, 12)})`);
