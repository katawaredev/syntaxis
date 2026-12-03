import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { zipSync } from "fflate";
import {
  APK_ARCH,
  APK_INDEX,
  MAX_TOOLCHAIN_BYTES,
  TOOLCHAINS,
} from "../crates/runtime-browser/bridge-src/terminal/toolchains.mjs";

const REPO_MOUNT = "/mnt/toolchains";
const FILE_PATH = /^(main|community)\/aarch64\/[a-zA-Z0-9_.+-]+\.apk$/;
const names = Object.keys(TOOLCHAINS);

async function download(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`Could not download ${url} (HTTP ${response.status}).`);
  return new Uint8Array(await response.arrayBuffer());
}

export async function buildToolchains(destination, distro, sdkVersion) {
  const output = join(destination, "toolchains");
  const stamp = join(output, "bundle.stamp");
  const key = createHash("sha256")
    .update(sdkVersion)
    .update(JSON.stringify(TOOLCHAINS))
    .update(readFileSync(new URL(import.meta.url)))
    .digest("hex");
  if (
    existsSync(stamp) &&
    readFileSync(stamp, "utf8").trim() === key &&
    names.every((name) => existsSync(join(output, `${name}.zip`)))
  ) {
    return;
  }

  const { checkSupport, createKernel, MemoryFs } = await import("unkernel/node");
  const support = await checkSupport();
  if (!support.ok) {
    throw new Error(
      `Building browser toolchains requires Node.js with JSPI: ${support.problems.join("; ")}`,
    );
  }
  const filesystem = new MemoryFs();
  const vm = await createKernel({
    distro,
    memoryMiB: 256,
    mounts: { [REPO_MOUNT]: filesystem },
  });
  vm.output.pipeTo(new WritableStream({ write() {} })).catch(() => {});
  try {
    const options = { cwd: "/", user: "root", signal: AbortSignal.timeout(90_000) };
    const release = await vm.exec("cat", ["/etc/alpine-release"], options);
    const branch = /^(\d+\.\d+)\.\d+\s*$/.exec(release.stdout)?.[1];
    const architecture = await vm.exec("apk", ["--print-arch"], options);
    if (!branch || architecture.stdout.trim() !== APK_ARCH) {
      throw new Error("Browser toolchains require a stable Alpine aarch64 image.");
    }

    const mirror = `https://dl-cdn.alpinelinux.org/alpine/v${branch}/`;
    const files = new Map();
    const fetchFile = (path) => {
      if (!files.has(path)) files.set(path, download(new URL(path, mirror)));
      return files.get(path);
    };
    for (const repository of ["main", "community"]) {
      const path = `${repository}/${APK_ARCH}/${APK_INDEX}`;
      filesystem.writeFile(`/${path}`, await fetchFile(path));
    }

    mkdirSync(output, { recursive: true });
    for (const [name, { packages, repositories }] of Object.entries(TOOLCHAINS)) {
      const args = [
        "--no-network",
        "--repositories-file",
        "/dev/null",
        ...repositories.flatMap((repository) => ["--repository", `${REPO_MOUNT}/${repository}`]),
        "fetch",
        "--simulate",
        "--url",
        "--recursive",
        ...packages,
      ];
      // Alpine verifies the repository signatures and resolves the exact
      // archives against the same index we ship with each package set.
      const result = await vm.exec("apk", args, options);
      const paths = result.stdout
        .trim()
        .split("\n")
        .map((path) => path.slice(REPO_MOUNT.length + 1));
      if (result.exitCode !== 0 || !paths.every((path) => FILE_PATH.test(path))) {
        throw new Error(
          `Could not resolve the ${name} packages: ${result.stderr.trim() || result.stdout.trim()}`,
        );
      }
      paths.push(...repositories.map((repository) => `${repository}/${APK_ARCH}/${APK_INDEX}`));
      const entries = await Promise.all(paths.map(async (path) => [path, await fetchFile(path)]));
      const archive = zipSync(Object.fromEntries(entries), { level: 0 });
      if (archive.byteLength > MAX_TOOLCHAIN_BYTES) {
        throw new Error(`The ${name} toolchain archive exceeds the browser size limit.`);
      }
      const path = join(output, `${name}.zip`);
      writeFileSync(`${path}.tmp`, archive);
      renameSync(`${path}.tmp`, path);
      console.log(
        `Staged Alpine ${name} toolchain (${(archive.byteLength / 1024 / 1024).toFixed(1)} MiB)`,
      );
    }
    writeFileSync(stamp, `${key}\n`);
  } finally {
    vm.stop();
    await vm.exited;
  }
}
