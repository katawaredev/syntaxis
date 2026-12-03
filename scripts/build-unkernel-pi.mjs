import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { MAX_TOOLCHAIN_BYTES } from "../crates/runtime-browser/bridge-src/terminal/toolchains.mjs";

const packageName = "@earendil-works/pi-coding-agent";
const manifestName = "package.json";
const license = new URL("./licenses/pi.LICENSE", import.meta.url);

function dependencyManifests(name, from) {
  return createRequire(from)
    .resolve.paths(name)
    .map((path) => join(path, name, manifestName));
}

export function buildPiToolchain(root, destination) {
  const key = createHash("sha256")
    .update(readFileSync(new URL(import.meta.url)))
    .update(readFileSync(license))
    .update(readFileSync(join(root, manifestName)))
    .update(readFileSync(join(root, "bun.lock")))
    .digest("hex");
  const toolchains = join(destination, "toolchains");
  const archive = join(toolchains, "pi.tar.gz");
  const stamp = join(toolchains, "pi.stamp");
  if (existsSync(archive) && existsSync(stamp) && readFileSync(stamp, "utf8").trim() === key)
    return;

  const workspace = mkdtempSync(join(tmpdir(), "syntaxis-unkernel-pi-"));
  try {
    const top = join(workspace, "lib/node_modules");
    const packages = new Map();
    const pending = [];
    function add(name, from, target) {
      const found = dependencyManifests(name, from).find(existsSync);
      if (!found) throw new Error(`Missing browser Pi dependency ${name} from ${from}`);
      const source = realpathSync(found);
      const installed = dependencyManifests(name, target).find((path) => packages.has(path));
      if (installed && packages.get(installed) === source) return;
      const dest = installed
        ? join(dirname(target), "node_modules", name, manifestName)
        : join(top, name, manifestName);
      packages.set(dest, source);
      pending.push({ source, dest });
    }
    add(packageName, join(root, manifestName), join(workspace, "lib", manifestName));
    for (const { source, dest } of pending) {
      const manifest = JSON.parse(readFileSync(source, "utf8"));
      const sourceDirectory = dirname(source);
      // Copy the npm package; nested dependencies are placed according to Node's resolution.
      cpSync(sourceDirectory, dirname(dest), {
        recursive: true,
        filter: (file) => !relative(sourceDirectory, file).split("/").includes("node_modules"),
      });
      for (const name of Object.keys(manifest.dependencies ?? {})) add(name, source, dest);
    }
    const pi = JSON.parse(readFileSync(join(top, packageName, manifestName), "utf8"));
    const pinned = JSON.parse(readFileSync(join(root, manifestName), "utf8")).devDependencies;
    if (pi.version !== pinned[packageName]) throw new Error("Browser Pi dependency is out of date");
    mkdirSync(join(workspace, "bin"));
    symlinkSync(`../lib/node_modules/${packageName}/${pi.bin.pi}`, join(workspace, "bin/pi"));
    cpSync(license, join(workspace, "LICENSE.pi"));
    mkdirSync(toolchains, { recursive: true });
    const temporaryArchive = `${archive}.${process.pid}.tmp`;
    try {
      execFileSync("tar", ["-czf", temporaryArchive, "-C", workspace, "LICENSE.pi", "bin", "lib"], {
        stdio: "inherit",
      });
      if (statSync(temporaryArchive).size > MAX_TOOLCHAIN_BYTES) {
        throw new Error("Browser Pi archive exceeds the toolchain size limit");
      }
      renameSync(temporaryArchive, archive);
      writeFileSync(stamp, `${key}\n`);
    } finally {
      rmSync(temporaryArchive, { force: true });
    }
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}
