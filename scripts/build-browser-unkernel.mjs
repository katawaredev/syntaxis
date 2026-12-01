import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

// Preserve upstream's relative ESM/worker URLs. Ship the pinned distro from our
// own origin; production never depends on GitHub release CORS or unkernel.dev.
export async function buildUnkernelAssets(root, cacheKey) {
  const source = resolve(root, "node_modules/unkernel");
  const destination = resolve(root, "crates/runtime-browser/assets/browser-unkernel-sdk");
  const stamp = resolve(destination, "bundle.stamp");
  if (
    existsSync(stamp) &&
    existsSync(resolve(destination, "alpine.erofs")) &&
    readFileSync(stamp, "utf8").trim() === cacheKey
  )
    return;
  const { fetchDistro } = await import("unkernel/node");
  const distro = await fetchDistro("alpine");
  mkdirSync(destination, { recursive: true });
  cpSync(resolve(source, "dist"), destination, { recursive: true });
  cpSync(distro, resolve(destination, "alpine.erofs"));
  for (const file of ["LICENSE", "LICENSE-MIT", "THIRD-PARTY.md", "package.json"])
    cpSync(resolve(source, file), resolve(destination, file));
  writeFileSync(stamp, `${cacheKey}\n`);
}
