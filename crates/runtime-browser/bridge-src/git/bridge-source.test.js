import { afterAll, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import githubGit from "../../../../apps/browser/api/github-git.mjs";
import { exactBytes, networkTimeouts } from "./bridge-source.js";

const bridge = globalThis.SyntaxisBrowserGit;
const temporary = mkdtempSync(join(tmpdir(), "syntaxis-git-test-"));
const remote = join(temporary, "remote.git");
// The bare repository the fake HTTP transport serves.
let served = remote;
const seed = join(temporary, "seed");
const originalFetch = globalThis.fetch;
const originalNavigator = globalThis.navigator;
const git = (...args) =>
  execFileSync("git", args, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
git("init", "--bare", "--initial-branch=main", remote);
git("init", "--initial-branch=main", seed);
git("-C", seed, "config", "user.name", "Fixture");
git("-C", seed, "config", "user.email", "fixture@example.test");
writeFileSync(join(seed, "README.md"), "initial\n");
git("-C", seed, "add", ".");
git("-C", seed, "commit", "-m", "Initial");
git("-C", seed, "remote", "add", "origin", remote);
git("-C", seed, "push", "origin", "main");

class Directory {
  kind = "directory";
  children = new Map();
  constructor(name) {
    this.name = name;
  }
  async getDirectoryHandle(name, { create = false } = {}) {
    return this.get(name, "directory", create);
  }
  async getFileHandle(name, { create = false } = {}) {
    return this.get(name, "file", create);
  }
  get(name, kind, create) {
    let value = this.children.get(name);
    if (value && value.kind !== kind) throw new DOMException("Wrong kind", "TypeMismatchError");
    if (!value && !create) throw new DOMException("Missing", "NotFoundError");
    if (!value) {
      value = kind === "directory" ? new Directory(name) : new FileHandle(name);
      this.children.set(name, value);
    }
    return value;
  }
  async removeEntry(name, { recursive = false } = {}) {
    const value = this.children.get(name);
    if (!value) throw new DOMException("Missing", "NotFoundError");
    if (value.kind === "directory" && value.children.size && !recursive)
      throw new Error("Not empty");
    this.children.delete(name);
  }
  async *keys() {
    yield* this.children.keys();
  }
  async *values() {
    yield* this.children.values();
  }
  async *entries() {
    yield* this.children.entries();
  }
}
// Matches WebKit's FileSystemWritableFileStream, which writes the entire backing
// ArrayBuffer of a typed array and ignores the view's byteOffset and byteLength.
// Correct bridge code must therefore pass exact buffers in every browser.
async function webkitChunkBytes(chunk) {
  if (typeof chunk === "string") return new TextEncoder().encode(chunk);
  if (ArrayBuffer.isView(chunk)) return new Uint8Array(chunk.buffer.slice(0));
  if (chunk instanceof Blob) return new Uint8Array(await chunk.arrayBuffer());
  return new Uint8Array(chunk.slice(0));
}
class FileHandle {
  kind = "file";
  bytes = new Uint8Array();
  constructor(name) {
    this.name = name;
  }
  async getFile() {
    return new File([this.bytes], this.name, { lastModified: Date.now() });
  }
  async createWritable() {
    let pending = new Uint8Array();
    return {
      write: async (chunk) => {
        pending = await webkitChunkBytes(chunk);
      },
      close: async () => {
        this.bytes = pending;
      },
      abort: async () => {},
    };
  }
}
let storage;
let requests;
const settings = {
  origin: "https://github.test",
  proxy: "https://proxy.test",
  username: "fixture",
  token: "private-test-token",
  name: "Browser User",
  email: "browser@example.test",
};

beforeEach(async () => {
  storage = new Directory("root");
  requests = [];
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      storage: { getDirectory: async () => storage },
      locks: {
        request: async (_name, { signal }, callback) => {
          signal.throwIfAborted();
          return callback();
        },
      },
    },
  });
  globalThis.__SYNTAXIS_BROWSER_WORKSPACE_ROOT__ = undefined;
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    const service = url.includes("git-receive-pack") ? "git-receive-pack" : "git-upload-pack";
    const advertising = options.method === "GET";
    const output = execFileSync(
      "git",
      [service.slice(4), "--stateless-rpc", ...(advertising ? ["--advertise-refs"] : []), served],
      { input: options.body },
    );
    const line = `# service=${service}\n`;
    const body = advertising
      ? Buffer.concat([
          Buffer.from((line.length + 4).toString(16).padStart(4, "0") + line + "0000"),
          output,
        ])
      : output;
    return new Response(body, {
      headers: {
        "content-type": `application/x-${service}-${advertising ? "advertisement" : "result"}`,
      },
    });
  };
  await bridge.configure(settings);
});

afterAll(() => {
  globalThis.fetch = originalFetch;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: originalNavigator });
  delete globalThis.__SYNTAXIS_BROWSER_WORKSPACE_ROOT__;
  rmSync(temporary, { recursive: true, force: true });
});

test("file writes pass exact bytes for WebKit's writable streams", async () => {
  const frame = new TextEncoder().encode("headerpayload");
  const view = frame.subarray(6);
  const copied = exactBytes(view);
  expect(copied).not.toBe(view);
  expect(new TextDecoder().decode(await webkitChunkBytes(copied))).toBe("payload");
  const whole = new Uint8Array([1, 2, 3]);
  expect(exactBytes(whole)).toBe(whole);
  const shared = new Uint8Array(new SharedArrayBuffer(4));
  expect(exactBytes(shared).buffer).toBeInstanceOf(ArrayBuffer);
});

async function clone(name, mode = "full", url = "https://github.test/org/repo.git") {
  const id = bridge.startClone({
    url,
    destination_parent: "/",
    directory_name: name,
    mode,
  });
  let status;
  do {
    status = await bridge.cloneStatus(id);
  } while (!status.done);
  await bridge.finishClone(id);
  if (status.error) throw new Error(status.error);
  const directory = await (
    await storage.getDirectoryHandle(".syntaxis-repositories")
  ).getDirectoryHandle(name);
  globalThis.__SYNTAXIS_BROWSER_WORKSPACE_ROOT__ = directory;
  return directory;
}

test("full clone, edit, stage, commit, push and fetch use a real Git remote", async () => {
  const directory = await clone("roundtrip");
  const marker = await (
    await directory.getDirectoryHandle(".git")
  ).getFileHandle("syntaxis-complete");
  expect(await (await marker.getFile()).text()).toBe("1");
  expect((await bridge.repository()).branch).toBe("main");
  const file = await directory.getFileHandle("README.md");
  const writer = await file.createWritable();
  await writer.write("edited in browser\n");
  await writer.close();
  expect((await bridge.repository()).changes[0].unstaged).toBe("modified");
  await bridge.stage(["README.md"]);
  const { oid } = await bridge.commit({ message: "Browser commit" });
  const detail = await bridge.commitDetail(oid);
  expect(detail.commit.author_name).toBe("Browser User");
  expect(detail.files_changed).toBe(1);
  expect(detail.patch).toContain("+edited in browser");
  expect(detail.additions).toBe(1);
  expect(detail.deletions).toBe(1);
  expect((await bridge.history({ offset: 1, limit: 1 }))[0].subject).toBe("Initial");
  await bridge.push({});
  expect(git("--git-dir", remote, "rev-parse", "main").trim()).toBe(oid);
  expect(git("--git-dir", remote, "show", "main:README.md")).toBe("edited in browser\n");
  await bridge.fetch();
  expect((await bridge.repository()).ahead).toBe(0);
  const config = await (
    await (await directory.getDirectoryHandle(".git")).getFileHandle("config")
  ).getFile();
  const configText = await config.text();
  expect(configText).not.toContain(settings.token);
  expect(configText).not.toContain(settings.proxy);
  expect(requests.every(({ url }) => url.startsWith(settings.proxy))).toBe(true);
  expect(
    requests.every(({ options }) => options.credentials === "omit" && options.redirect === "error"),
  ).toBe(true);
});

test("hosted GitHub relay clones and pushes without an external proxy", async () => {
  const site = "https://app.test";
  const document = Object.getOwnPropertyDescriptor(globalThis, "document");
  const location = Object.getOwnPropertyDescriptor(globalThis, "location");
  const gitFetch = globalThis.fetch;
  const github = { ...settings, origin: "https://github.com", proxy: "" };
  const remoteUrl = `${github.origin}/org/repo.git`;
  const authorization = `Basic ${btoa(`${github.username}:${github.token}`)}`;
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { querySelector: (selector) => selector === 'meta[name="syntaxis-github-git"]' },
  });
  Object.defineProperty(globalThis, "location", { configurable: true, value: new URL(site) });
  globalThis.fetch = async (url, options) => {
    const target = new URL(url);
    if (target.origin === site) {
      expect(target.pathname).toBe("/api/github-git");
      expect(options.credentials).toBe("omit");
      const headers = new Headers(options.headers);
      headers.set("sec-fetch-site", "same-origin");
      return githubGit.fetch(new Request(target, { ...options, headers }));
    }
    expect(target.origin).toBe(github.origin);
    expect(options.redirect).toBe("error");
    const auth = options.headers.get("authorization");
    if (target.href.includes("git-receive-pack") && auth !== authorization) {
      return new Response(null, { status: 401 });
    }
    const body = options.body ? await new Response(options.body).arrayBuffer() : undefined;
    return gitFetch(target.href, { ...options, body: body && new Uint8Array(body) });
  };
  try {
    await bridge.configure(github);
    const directory = await clone("hosted", "full", remoteUrl);
    const writer = await (
      await directory.getFileHandle("hosted.txt", { create: true })
    ).createWritable();
    await writer.write("through the relay\n");
    await writer.close();
    await bridge.stage(["hosted.txt"]);
    const { oid } = await bridge.commit({ message: "Hosted browser commit" });
    await bridge.push({});
    expect(git("--git-dir", remote, "rev-parse", "main").trim()).toBe(oid);
    expect(
      requests.some(
        ({ url, options }) =>
          url === `${remoteUrl}/git-receive-pack` &&
          options.headers.get("authorization") === authorization,
      ),
    ).toBe(true);
    const gitDirectory = await directory.getDirectoryHandle(".git");
    const config = await (await (await gitDirectory.getFileHandle("config")).getFile()).text();
    expect(config).toContain(remoteUrl);
    expect(config).not.toContain("/api/github-git");
  } finally {
    globalThis.fetch = gitFetch;
    if (document) Object.defineProperty(globalThis, "document", document);
    else delete globalThis.document;
    if (location) Object.defineProperty(globalThis, "location", location);
    else delete globalThis.location;
  }
});

test("the hosted relay rejects requests outside GitHub Smart HTTP", async () => {
  const endpoint = new URL("https://app.test/api/github-git");
  endpoint.searchParams.set("path", "/org/repo.git/info/refs");
  endpoint.searchParams.set("service", "git-upload-pack");
  const status = async (headers, method = "GET") =>
    (await githubGit.fetch(new Request(endpoint, { method, headers }))).status;
  const sameOrigin = { "sec-fetch-site": "same-origin" };
  expect(await status({ "sec-fetch-site": "cross-site" })).toBe(403);
  expect(await status({})).toBe(403);
  expect(await status({ ...sameOrigin, origin: "https://other.test" })).toBe(403);
  expect(await status(sameOrigin, "DELETE")).toBe(405);
  endpoint.searchParams.set("path", "//other.test/org/repo.git/info/refs");
  expect(await status(sameOrigin)).toBe(400);
  endpoint.searchParams.set("path", "/org/../info/refs");
  expect(await status(sameOrigin)).toBe(400);
  endpoint.searchParams.set("path", "/org/repo.git");
  expect(await status(sameOrigin)).toBe(400);
  expect(requests).toHaveLength(0);
});

test("shallow clones retain shallow metadata and cannot overwrite an existing project", async () => {
  const directory = await clone("shallow", "shallow");
  expect(await (await directory.getDirectoryHandle(".git")).getFileHandle("shallow")).toBeTruthy();
  await expect(clone("shallow")).rejects.toThrow("destination already exists");
  const marker = await (
    await directory.getDirectoryHandle(".git")
  ).getFileHandle("syntaxis-complete");
  expect(await (await marker.getFile()).text()).toBe("1");
});

test("a device clone registers the checked-out child and keeps the parent out of the workspace", async () => {
  const parent = new Directory("Projects");
  const sibling = await parent.getFileHandle("keep.txt", { create: true });
  const request = {
    url: "https://github.test/org/repo.git",
    destination_parent: "/",
    directory_name: "local-repo",
    mode: "shallow",
  };
  async function checkClone(register, name = request.directory_name) {
    const id = bridge.startLocalClone({ ...request, directory_name: name }, parent, register);
    let status;
    do {
      status = await bridge.cloneStatus(id);
    } while (!status.done);
    bridge.finishClone(id);
    return status;
  }

  const status = await checkClone(async (child) => {
    expect(child).toBe(await parent.getDirectoryHandle("local-repo"));
    expect(await (await (await child.getFileHandle("README.md")).getFile()).text()).toBe(
      git("--git-dir", remote, "show", "HEAD:README.md"),
    );
    const dotGit = await child.getDirectoryHandle(".git");
    expect(await dotGit.getFileHandle("shallow")).toBeTruthy();
    return "browser-project-local-repo";
  });
  expect(status.error).toBeNull();
  expect(status.slug).toBe("browser-project-local-repo");
  await expect(storage.getDirectoryHandle(".syntaxis-repositories")).rejects.toThrow("Missing");

  const duplicate = await checkClone(() => {
    throw new Error("Should never register an existing directory.");
  });
  expect(duplicate.error).toContain("destination already exists");
  expect(await parent.getDirectoryHandle("local-repo")).toBeTruthy();
  const rejected = await checkClone(() => {
    throw new Error("Could not save project record.");
  }, "rejected");
  expect(rejected.error).toBe("Could not save project record.");
  await expect(parent.getDirectoryHandle("rejected")).rejects.toThrow("Missing");
  expect(await parent.getFileHandle("keep.txt")).toBe(sibling);
});

test("cancellation cleans up the new clone and leaves unrelated workspace files alone", async () => {
  const sentinel = await storage.getFileHandle("keep.txt", { create: true });
  let started;
  const fetching = new Promise((resolve) => {
    started = resolve;
  });
  globalThis.fetch = async (_url, options) => {
    started();
    return new Promise((_resolve, reject) =>
      options.signal.addEventListener("abort", () => reject(new Error("aborted"))),
    );
  };
  const id = bridge.startClone({
    url: "https://github.test/org/repo.git",
    destination_parent: "/",
    directory_name: "cancelled",
    mode: "full",
  });
  await fetching;
  bridge.cancelClone(id);
  let result;
  do {
    result = await bridge.cloneStatus(id);
  } while (!result.done);
  expect(result.cancelled).toBe(true);
  expect(await storage.getFileHandle("keep.txt")).toBe(sentinel);
  const projects = await storage.getDirectoryHandle(".syntaxis-repositories");
  await expect(projects.getDirectoryHandle("cancelled")).rejects.toThrow("Missing");
  expect((await bridge.cloneStatus(id)).cancelled).toBe(true);
  bridge.finishClone(id);
});

test("credentials are scoped to the configured origin and cannot be embedded in URLs", async () => {
  expect(() => bridge.startClone({ url: "https://user:secret@github.test/repo" })).toThrow(
    "embedded credentials",
  );
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    return new Response(null, { status: 401 });
  };
  await expect(bridge.check("https://other.test/repo.git")).rejects.toThrow(
    "Authentication required",
  );
  expect(
    requests.every(
      ({ options }) => !options.headers.Authorization && !options.headers.authorization,
    ),
  ).toBe(true);
  requests = [];
  await expect(bridge.check("https://github.test/repo.git")).rejects.toThrow(
    "authentication failed",
  );
  expect(
    requests.some(({ options }) =>
      Object.values(options.headers).some((value) =>
        String(value).includes(Buffer.from(`fixture:${settings.token}`).toString("base64")),
      ),
    ),
  ).toBe(true);
});

test("unsafe and unsupported operations fail without network requests", async () => {
  expect(() =>
    bridge.startClone({
      url: "https://github.test/repo.git",
      directory_name: "../escape",
      destination_parent: "/",
    }),
  ).toThrow("destination");
  expect(() =>
    bridge.startClone({
      url: "https://github.test/repo.git",
      directory_name: "blobless",
      destination_parent: "/",
      mode: "blobless",
    }),
  ).toThrow("Blobless");
  await expect(bridge.push({ force_with_lease: true })).rejects.toThrow("Force-with-lease");
  expect(requests).toHaveLength(0);
});

test("line counts distinguish index and worktree, including separated edits", async () => {
  const directory = await clone("counts");
  const file = await directory.getFileHandle("counts.txt", { create: true });
  const write = async (text) => {
    const writer = await file.createWritable();
    await writer.write(text);
    await writer.close();
  };
  await write("one\ntwo\nthree\nfour\nfive\n");
  expect(
    (await bridge.repository()).changes.find((c) => c.path === "counts.txt").unstaged_additions,
  ).toBe(5);
  await bridge.stage(["counts.txt"]);
  await bridge.commit({ message: "Count baseline" });
  await write("ONE\ntwo\nthree\nfour\nFIVE\n");
  await bridge.stage(["counts.txt"]);
  await write("ONE\ntwo\nthree\nfour\nFIVE\nsix\n");
  expect((await bridge.repository()).changes.find((c) => c.path === "counts.txt")).toMatchObject({
    staged_additions: 2,
    staged_deletions: 2,
    unstaged_additions: 1,
    unstaged_deletions: 0,
  });
  await write("\0binary");
  expect(
    (await bridge.repository()).changes.find((c) => c.path === "counts.txt").unstaged_additions,
  ).toBe(0);
});

test("amend replaces HEAD, preserves its author and includes staged changes", async () => {
  const directory = await clone("amend");
  const original = (await bridge.history({ offset: 0, limit: 1 }))[0];
  const { oid: renamed } = await bridge.commit({ message: "Amended message", amend: true });
  const first = await bridge.commitDetail(renamed);
  expect(first.commit.parents).toEqual(original.parents);
  expect(first.commit.author_name).toBe(original.author_name);
  expect(first.commit.authored_unix_seconds).toBe(original.timestamp);
  const writer = await (await directory.getFileHandle("README.md")).createWritable();
  await writer.write("amended content\n");
  await writer.close();
  await bridge.stage(["README.md"]);
  const { oid } = await bridge.commit({ message: "Amended content", amend: true });
  expect(oid).not.toBe(renamed);
  expect((await bridge.commitDetail(oid)).commit.parents).toEqual(original.parents);
  expect((await bridge.repository()).changes).toEqual([]);
});

test("staged diffs read index content for root and nested files", async () => {
  const directory = await clone("index-diffs");
  const nested = await directory.getDirectoryHandle("src", { create: true });
  const rootFile = await directory.getFileHandle("README.md");
  const nestedFile = await nested.getFileHandle("app.js", { create: true });
  const write = async (file, text) => {
    const writer = await file.createWritable();
    await writer.write(text);
    await writer.close();
  };
  await write(nestedFile, "original nested\n");
  await bridge.stage(["src/app.js"]);
  await bridge.commit({ message: "Nested baseline" });
  for (const [path, file] of [
    ["README.md", rootFile],
    ["src/app.js", nestedFile],
  ]) {
    const before = await bridge.diff(path, "worktree");
    expect(before.before).toBe(before.after);
    expect(before.before).not.toBe("");
    await write(file, "staged content\n");
    const unstaged = await bridge.diff(path, "worktree");
    await bridge.stage([path]);
    expect(await bridge.diff(path, "staged")).toEqual(unstaged);
    await write(file, "later edit\n");
    expect(await bridge.diff(path, "worktree")).toMatchObject({
      before: "staged content\n",
      after: "later edit\n",
    });
    expect((await bridge.diff(path, "staged")).after).toBe("staged content\n");
    await bridge.discard([path]);
    expect(await (await file.getFile()).text()).toBe("staged content\n");
  }
});

test("executable and symbolic link modes survive clone, refresh, stage, unstage and discard", async () => {
  const modesRemote = join(temporary, "modes.git");
  const modesSeed = join(temporary, "modes-seed");
  git("init", "--bare", "--initial-branch=main", modesRemote);
  git("init", "--initial-branch=main", modesSeed);
  git("-C", modesSeed, "config", "user.name", "Fixture");
  git("-C", modesSeed, "config", "user.email", "fixture@example.test");
  mkdirSync(join(modesSeed, "bin"));
  writeFileSync(join(modesSeed, "README.md"), "modes\n");
  writeFileSync(join(modesSeed, "run.sh"), "#!/bin/sh\necho run\n");
  writeFileSync(join(modesSeed, "bin", "tool"), "#!/bin/sh\necho tool\n");
  chmodSync(join(modesSeed, "run.sh"), 0o755);
  chmodSync(join(modesSeed, "bin", "tool"), 0o755);
  symlinkSync("README.md", join(modesSeed, "link"));
  git("-C", modesSeed, "add", ".");
  git("-C", modesSeed, "commit", "-m", "Modes");
  git("-C", modesSeed, "push", modesRemote, "main");
  const tree = () =>
    Object.fromEntries(
      git("--git-dir", modesRemote, "ls-tree", "-r", "main")
        .trim()
        .split("\n")
        .map((line) => {
          const [mode, , , path] = line.split(/\s+/);
          return [path, mode];
        }),
    );
  const expected = {
    "README.md": "100644",
    "bin/tool": "100755",
    link: "120000",
    "run.sh": "100755",
  };
  expect(tree()).toEqual(expected);

  served = modesRemote;
  try {
    const directory = await clone("modes");
    const text = async (file) => (await file.getFile()).text();
    const write = async (file, value) => {
      const writer = await file.createWritable();
      await writer.write(value);
      await writer.close();
    };
    // Browser storage has no links: the link is a file holding its target.
    const link = await directory.getFileHandle("link");
    expect(await text(link)).toBe("README.md");
    expect((await bridge.repository()).changes).toEqual([]);
    expect((await bridge.repository()).changes).toEqual([]);

    const run = await directory.getFileHandle("run.sh");
    await write(run, "#!/bin/sh\necho changed\n");
    expect((await bridge.repository()).changes.map((change) => change.path)).toEqual(["run.sh"]);
    await bridge.stage(["run.sh"]);
    await bridge.unstage(["run.sh"]);
    await bridge.stage(["run.sh"]);

    const tool = await (await directory.getDirectoryHandle("bin")).getFileHandle("tool");
    await write(tool, "#!/bin/sh\necho staged then unstaged\n");
    await bridge.stage(["bin/tool"]);
    await bridge.unstage(["bin/tool"]);
    await bridge.discard(["bin/tool"]);
    expect(await text(tool)).toBe("#!/bin/sh\necho tool\n");

    await write(link, "run.sh");
    await bridge.stage(["link"]);
    await bridge.commit({ message: "Edit in browser" });
    await bridge.push({});
    expect(tree()).toEqual(expected);
    expect(git("--git-dir", modesRemote, "cat-file", "-p", "main:link")).toBe("run.sh");
    expect(git("--git-dir", modesRemote, "show", "main:run.sh")).toBe("#!/bin/sh\necho changed\n");

    // Restoring a deleted file recreates its missing parent directory.
    await directory.removeEntry("bin", { recursive: true });
    expect((await bridge.repository()).changes).toMatchObject([
      { path: "bin/tool", unstaged: "deleted" },
    ]);
    await bridge.discard(["bin/tool"]);
    expect(
      await text(await (await directory.getDirectoryHandle("bin")).getFileHandle("tool")),
    ).toBe("#!/bin/sh\necho tool\n");
    expect((await bridge.repository()).changes).toEqual([]);
  } finally {
    served = remote;
  }
});

test("pull keeps untracked files, restores the branch on conflicts and explains rejections", async () => {
  const pullRemote = join(temporary, "pull.git");
  const pullSeed = join(temporary, "pull-seed");
  git("init", "--bare", "--initial-branch=main", pullRemote);
  git("init", "--initial-branch=main", pullSeed);
  git("-C", pullSeed, "config", "user.name", "Fixture");
  git("-C", pullSeed, "config", "user.email", "fixture@example.test");
  const seedCommit = (path, content, message) => {
    writeFileSync(join(pullSeed, path), content);
    git("-C", pullSeed, "add", ".");
    git("-C", pullSeed, "commit", "-m", message);
    git("-C", pullSeed, "push", pullRemote, "main");
    return git("-C", pullSeed, "rev-parse", "HEAD").trim();
  };
  const initial = seedCommit("README.md", "pull\n", "Initial");

  served = pullRemote;
  try {
    const directory = await clone("pull");
    const write = async (name, content) => {
      const writer = await (await directory.getFileHandle(name, { create: true })).createWritable();
      await writer.write(content);
      await writer.close();
    };
    const incoming = seedCommit("incoming.txt", "from upstream\n", "Add incoming");
    await write("incoming.txt", "local untracked\n");
    await expect(bridge.pull()).rejects.toThrow(
      "These files would be overwritten: incoming.txt. Commit, discard, or move them",
    );
    const blocked = await bridge.repository();
    expect(blocked.commits[0].oid).toBe(initial);
    expect(blocked.changes).toMatchObject([{ path: "incoming.txt", staged: null }]);

    await directory.removeEntry("incoming.txt");
    await write("notes.txt", "keep me\n");
    await bridge.pull();
    const pulled = await bridge.repository();
    expect(pulled.commits[0].oid).toBe(incoming);
    expect(pulled.changes).toMatchObject([{ path: "notes.txt", unstaged: "added" }]);

    await write("README.md", "local commit\n");
    await bridge.stage(["README.md"]);
    await bridge.commit({ message: "Local" });
    seedCommit("upstream.txt", "diverged\n", "Upstream");
    await expect(bridge.pull()).rejects.toThrow("The branch and its upstream have diverged");
    await expect(bridge.push({})).rejects.toThrow(
      "The remote has commits that this branch does not. Pull, then push again.",
    );
  } finally {
    served = remote;
  }
});

test("commit details describe submodule pointers and mode changes without reading them", async () => {
  const detailRemote = join(temporary, "detail.git");
  const detailSeed = join(temporary, "detail-seed");
  git("init", "--bare", "--initial-branch=main", detailRemote);
  git("init", "--initial-branch=main", detailSeed);
  git("-C", detailSeed, "config", "user.name", "Fixture");
  git("-C", detailSeed, "config", "user.email", "fixture@example.test");
  writeFileSync(join(detailSeed, "tool.sh"), "echo tool\n");
  git("-C", detailSeed, "add", ".");
  git("-C", detailSeed, "commit", "-m", "Initial");
  const pointer = "1234567890abcdef1234567890abcdef12345678";
  git("-C", detailSeed, "update-index", "--add", "--cacheinfo", `160000,${pointer},vendor/lib`);
  git("-C", detailSeed, "update-index", "--chmod=+x", "tool.sh");
  git("-C", detailSeed, "commit", "-m", "Submodule and mode");
  git("-C", detailSeed, "push", detailRemote, "main");

  served = detailRemote;
  try {
    await clone("detail");
    const head = (await bridge.history({ offset: 0, limit: 1 }))[0];
    const detail = await bridge.commitDetail(head.oid);
    expect(detail.files_changed).toBe(2);
    expect(detail.patch).toContain(
      "diff --git a/tool.sh b/tool.sh\nold mode 100644\nnew mode 100755\n",
    );
    expect(detail.patch).toContain("Submodule vendor/lib 0000000..1234567\n");
  } finally {
    served = remote;
  }
});

test("renamed branches keep their upstream and remote URLs may end with a slash", async () => {
  await clone("rename", "full", "https://github.test/org/repo.git/");
  expect(requests.every(({ url }) => !url.includes(".git//"))).toBe(true);
  expect((await bridge.renameBranch({ oldref: "main", ref: "renamed" })).upstream).toBe(
    "origin/main",
  );
  await bridge.pull();
});

test("stalled Git connections fail instead of blocking later operations", async () => {
  await clone("stalled");
  const gitFetch = globalThis.fetch;
  const timeouts = { ...networkTimeouts };
  networkTimeouts.response = 50;
  try {
    // The server never answers.
    globalThis.fetch = (_url, { signal }) =>
      new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason)),
      );
    await expect(bridge.fetch()).rejects.toThrow("The Git server stopped responding");
    // The server answers, then stops sending.
    let abandoned = false;
    globalThis.fetch = async (_url, { signal }) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("001e# service=git-upload-pack\n"));
            signal.addEventListener("abort", () => {
              abandoned = true;
              controller.error(signal.reason);
            });
          },
        }),
        { headers: { "content-type": "application/x-git-upload-pack-advertisement" } },
      );
    await expect(bridge.fetch()).rejects.toThrow("The Git server stopped responding");
    expect(abandoned).toBe(true);
  } finally {
    Object.assign(networkTimeouts, timeouts);
    globalThis.fetch = gitFetch;
  }
  expect((await bridge.repository()).branch).toBe("main");
});

test("an interrupted private clone does not block cloning to the same name", async () => {
  const projects = await storage.getDirectoryHandle(".syntaxis-repositories", { create: true });
  const leftover = await projects.getDirectoryHandle("interrupted", { create: true });
  await (
    await leftover.getDirectoryHandle(".git", { create: true })
  ).getFileHandle("HEAD", {
    create: true,
  });
  const directory = await clone("interrupted");
  expect(await (await directory.getFileHandle("README.md")).getFile()).toBeTruthy();
  await expect(clone("interrupted")).rejects.toThrow("destination already exists");
});
