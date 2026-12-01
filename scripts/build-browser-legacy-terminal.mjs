#!/usr/bin/env node

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildWasmerAssets } from "./build-browser-wasmer.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = resolve(root, "crates/runtime-browser/bridge-src/terminal/legacy-bridge-source.js");
const zlibShim = resolve(root, "crates/runtime-browser/bridge-src/terminal/zlib-shim.js");
const outputDir = resolve(root, "crates/runtime-browser/assets");
const destination = resolve(outputDir, "browser-legacy-terminal.bundle.js");
const stamp = resolve(outputDir, "browser-legacy-terminal.bundle.stamp");
const manifest = resolve(root, "package.json");
const lockfile = resolve(root, "bun.lock");
const script = fileURLToPath(import.meta.url);
const wasmerSource = resolve(root, "crates/runtime-browser/bridge-src/terminal/wasmer-command.js");
const cacheKey = createHash("sha256")
  .update("syntaxis-browser-terminal-v1\0")
  .update(readFileSync(script))
  .update(readFileSync(source))
  .update(readFileSync(wasmerSource))
  .update(readFileSync(resolve(root, "scripts/build-browser-wasmer.mjs")))
  .update(readFileSync(zlibShim))
  .update(readFileSync(manifest))
  .update(readFileSync(lockfile))
  .digest("hex");

await buildWasmerAssets(root, cacheKey);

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
  alias: {
    "node:zlib": zlibShim,
  },
});

if (result.errors.length > 0) process.exit(1);

writeFileSync(stamp, `${cacheKey}\n`);
console.log(`Built browser just-bash bundle (${cacheKey.slice(0, 12)})`);
