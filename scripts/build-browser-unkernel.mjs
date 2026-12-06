import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildToolchains } from "./build-unkernel-toolchains.mjs";
import { buildPiToolchain } from "./build-unkernel-pi.mjs";

// Preserve upstream's relative ESM/worker URLs. Ship the pinned distro from our
// own origin; production never depends on GitHub release CORS or unkernel.dev.
export async function buildUnkernelAssets(root) {
  const source = resolve(root, "node_modules/unkernel");
  const destination = resolve(root, "crates/runtime-browser/assets/browser-unkernel-sdk");
  const stamp = resolve(destination, "bundle.stamp");
  const distro = resolve(destination, "alpine.erofs");
  const manifest = readFileSync(resolve(source, "package.json"), "utf8");
  const { version } = JSON.parse(manifest);
  const cacheKey = createHash("sha256")
    .update(readFileSync(new URL(import.meta.url)))
    .update(manifest)
    .digest("hex");
  if (!(
    existsSync(stamp) &&
    existsSync(distro) &&
    existsSync(resolve(destination, "web.mjs")) &&
    readFileSync(stamp, "utf8").trim() === cacheKey
  )) {
    const { fetchDistro } = await import("unkernel/node");
    mkdirSync(destination, { recursive: true });
    cpSync(resolve(source, "dist"), destination, { recursive: true });
    cpSync(await fetchDistro("alpine"), distro);
    for (const file of ["LICENSE", "LICENSE-MIT", "THIRD-PARTY.md", "package.json"])
      cpSync(resolve(source, file), resolve(destination, file));
    writeFileSync(stamp, `${cacheKey}\n`);
  }
  await buildToolchains(destination, distro, version);
  buildPiToolchain(root, destination);
}
