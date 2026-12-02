import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const read = (path) => readFile(join(root, path), "utf8");
const version = (tool) => {
  const result = spawnSync("bash", ["scripts/dev-tool-version.sh", tool], { cwd: root });
  expect(result.status).toBe(0);
  return result.stdout.toString().trim();
};

test("bootstrap, CI and deployment use the managed tool versions", async () => {
  const mise = await read("mise.toml");
  const docker = await read("Dockerfile");
  const ci = await read(".github/workflows/ci.yml");
  const android = await read(".github/workflows/publish-android.yml");
  expect(mise).toContain(`version = "${version("rust")}"`);
  for (const [tool, argument] of [
    ["rust", "RUST_VERSION"],
    ["node", "NODE_VERSION"],
    ["bun", "BUN_VERSION"],
    ["cargo:dioxus-cli", "DIOXUS_VERSION"],
    ["just", "JUST_VERSION"],
  ]) {
    expect(docker).toContain(`ARG ${argument}=${version(tool)}`);
  }
  expect(ci).toContain(`toolchain: ${version("rust")}`);
  for (const workflow of [ci, android]) {
    expect(workflow).toContain(`bun-version: ${version("bun")}`);
    expect(workflow.replaceAll("'", '"')).toContain(`version: "${version("cargo-binstall")}"`);
    expect(workflow).toContain(`dioxus-cli@${version("cargo:dioxus-cli")}`);
  }
  const androidBackendSteps = Bun.YAML.parse(android).jobs.backend.steps;
  const readToolchain = androidBackendSteps.find((step) => step.id === "rust-toolchain");
  const setupRust = androidBackendSteps.find((step) =>
    step.uses?.startsWith("dtolnay/rust-toolchain@"),
  );
  expect(readToolchain?.run).toContain('open("rust-toolchain.toml", "rb")');
  expect(setupRust?.with?.toolchain).toBe("${{ steps.rust-toolchain.outputs.channel }}");
  expect(android).toContain(`node-version: '${version("node")}'`);
  const primitiveRevisions = new Set();
  for await (const path of new Bun.Glob("crates/*/Cargo.toml").scan({ cwd: root })) {
    const revision = (await read(path)).match(/dioxus-primitives = .*rev = "([^"]+)"/);
    if (revision) primitiveRevisions.add(revision[1]);
  }
  expect(primitiveRevisions.size).toBe(1);
  expect(spawnSync("bash", ["scripts/dev-tool-version.sh", "unknown"], { cwd: root }).status).toBe(
    1,
  );
});

test.each([false, true])(
  "just install provisions Rust and installs or upgrades cargo-binstall (existing: %s)",
  async (existing) => {
    const directory = await mkdtemp(join(tmpdir(), "syntaxis-install-"));
    const log = join(directory, "calls");
    try {
      for (const command of ["rustup", "cargo"]) {
        await writeFile(
          join(directory, command),
          `#!/usr/bin/env bash\nprintf '%s\\n' '${command}' "$@" >> "$SYNTAXIS_INSTALL_TEST_LOG"\n`,
          { mode: 0o755 },
        );
      }
      if (existing) {
        await writeFile(
          join(directory, "cargo-binstall"),
          "#!/usr/bin/env bash\nprintf '0.0.0\\n'\n",
          { mode: 0o755 },
        );
      }
      const result = spawnSync(Bun.which("just"), ["install-binstall"], {
        cwd: root,
        env: {
          ...process.env,
          PATH: `${directory}:/usr/bin:/bin`,
          SYNTAXIS_INSTALL_TEST_LOG: log,
        },
      });
      expect(result.status).toBe(0);
      const calls = (await readFile(log, "utf8")).trim().split("\n");
      expect(calls.slice(0, 4)).toEqual(["rustup", "toolchain", "install", version("rust")]);
      expect(calls).toContain("wasm32-unknown-unknown");
      expect(calls.slice(calls.indexOf("cargo"))).toEqual([
        "cargo",
        "install",
        "cargo-binstall",
        "--locked",
        "--version",
        version("cargo-binstall"),
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);
