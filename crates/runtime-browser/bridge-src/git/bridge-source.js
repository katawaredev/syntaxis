import * as git from "isomorphic-git";
import { Buffer } from "buffer";
import http from "isomorphic-git/http/web";

globalThis.Buffer ??= Buffer;

const DIR = "/";
const GITDIR = "/.git";
const encoder = new TextEncoder();
const decoder = new TextDecoder();
let cache = {};
let operationRoot;
let cancellation;
let queue = Promise.resolve();
const connections = new Map();
let identity = { name: "", email: "" };
const clones = new Map();
const PROJECTS = ".syntaxis-repositories";
let indexStats = new Map();
// Browser storage has no executable bit and no symbolic links. Worktree modes
// for executables (100755) and links (120000) come from the index and change
// as Git writes the worktree. A link is a regular file that contains its
// target, as with Git's core.symlinks=false.
let modes = new Map();
let indexLoaded = false;
let observedWorkspaceRevision;
let forceWorktreeScan = false;

// Native Git in the browser's Linux guest shares this same .git directory.
// Drop object/index caches after guest mutations before the GUI queries it.
globalThis.addEventListener?.("syntaxis-unkernel-changes", () => {
  cache = {};
  indexLoaded = false;
  forceWorktreeScan = true;
});

// WebKit writes the whole backing ArrayBuffer of a typed array passed to
// FileSystemWritableFileStream.write(), ignoring byteOffset and byteLength.
// Buffer and Uint8Array arguments can be views into larger allocations, so copy
// those; a view that already spans its whole, unshared buffer is written as is.
export function exactBytes(bytes) {
  if (bytes instanceof ArrayBuffer) return bytes;
  const { buffer, byteOffset, byteLength } = bytes;
  if (buffer instanceof ArrayBuffer && byteOffset === 0 && byteLength === buffer.byteLength)
    return bytes;
  return new Uint8Array(buffer, byteOffset, byteLength).slice();
}

function fsError(code, path, message) {
  const error = new Error(`${message}: ${path}`);
  error.code = code;
  error.path = path;
  return error;
}

function parts(path) {
  const result = String(path)
    .replaceAll("\\", "/")
    .split("/")
    .filter((part) => part && part !== ".");
  if (result.includes("..")) throw new Error("Parent traversal is unavailable in browser Git.");
  return result;
}

async function workspaceRoot() {
  cancellation?.throwIfAborted();
  return (
    operationRoot ??
    globalThis.__SYNTAXIS_BROWSER_WORKSPACE_ROOT__ ??
    navigator.storage.getDirectory()
  );
}

async function directoryAt(path, create = false) {
  let directory = await workspaceRoot();
  for (const part of parts(path)) {
    try {
      directory = await directory.getDirectoryHandle(part, { create });
    } catch (error) {
      throw fsError(
        error?.name === "TypeMismatchError" ? "ENOTDIR" : "ENOENT",
        path,
        "Directory is unavailable",
      );
    }
  }
  return directory;
}

async function parentAt(path, create = false) {
  const segments = parts(path);
  const name = segments.pop();
  if (!name) throw fsError("EINVAL", path, "A file name is required");
  return { directory: await directoryAt(`/${segments.join("/")}`, create), name };
}

async function handleAt(path) {
  if (parts(path).length === 0) return { handle: await workspaceRoot(), kind: "directory" };
  const { directory, name } = await parentAt(path);
  try {
    return { handle: await directory.getFileHandle(name), kind: "file" };
  } catch (fileError) {
    try {
      return { handle: await directory.getDirectoryHandle(name), kind: "directory" };
    } catch {
      throw fsError(
        fileError?.name === "TypeMismatchError" ? "EISDIR" : "ENOENT",
        path,
        "Entry is unavailable",
      );
    }
  }
}

function pathInode(path) {
  let hash = 2166136261;
  for (const character of path) {
    hash ^= character.codePointAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function key(path) {
  return parts(path).join("/");
}

function stats(kind, file, path) {
  const modified = file?.lastModified ?? 0;
  const indexed = forceWorktreeScan ? undefined : indexStats.get(key(path));
  const mode = kind === "directory" ? 0o040000 : (modes.get(key(path)) ?? 0o100644);
  return {
    size: file?.size ?? 0,
    mode,
    mtimeMs: modified,
    ctimeMs: modified,
    uid: indexed?.uid ?? 0,
    gid: indexed?.gid ?? 0,
    dev: indexed?.dev ?? 0,
    ino: indexed?.ino ?? pathInode(path),
    ctimeSeconds: indexed?.ctimeSeconds,
    ctimeNanoseconds: indexed?.ctimeNanoseconds,
    mtime: new Date(modified),
    ctime: new Date(modified),
    isFile: () => kind === "file" && mode !== 0o120000,
    isDirectory: () => kind === "directory",
    isSymbolicLink: () => mode === 0o120000,
  };
}

function forgetModes(path, recursive = false) {
  const prefix = `${key(path)}/`;
  modes.delete(key(path));
  if (recursive) for (const name of modes.keys()) if (name.startsWith(prefix)) modes.delete(name);
}

async function removeTree(directory) {
  for await (const [name, handle] of directory.entries()) {
    if (handle.kind === "directory") await removeTree(handle);
    await directory.removeEntry(name);
  }
}

const fs = {
  promises: {
    async readFile(path, options) {
      const { handle, kind } = await handleAt(path);
      if (kind !== "file") throw fsError("EISDIR", path, "Cannot read a directory");
      const file = await handle.getFile();
      const bytes = new Uint8Array(await file.arrayBuffer());
      const encoding = typeof options === "string" ? options : options?.encoding;
      return encoding ? decoder.decode(bytes) : bytes;
    },
    async writeFile(path, value, options) {
      const { directory, name } = await parentAt(path);
      let handle;
      try {
        handle = await directory.getFileHandle(name, { create: true });
      } catch {
        throw fsError("ENOENT", path, "Parent directory is unavailable");
      }
      // Strings are always written as UTF-8; byte content is stored unchanged.
      const bytes = exactBytes(typeof value === "string" ? encoder.encode(value) : value);
      const writable = await handle.createWritable();
      try {
        await writable.write(bytes);
        await writable.close();
      } catch (error) {
        await writable.abort().catch(() => {});
        throw error;
      }
      // Git passes a mode when it creates a file during checkout. Without one,
      // a rewritten file keeps its mode, as on a POSIX filesystem.
      const mode = typeof options === "object" ? options?.mode : undefined;
      if (mode !== undefined) {
        if (mode & 0o111) modes.set(key(path), 0o100755);
        else modes.delete(key(path));
      }
    },
    async mkdir(path) {
      const { directory, name } = await parentAt(path);
      try {
        await directory.getDirectoryHandle(name, { create: true });
      } catch {
        throw fsError("ENOENT", path, "Could not create directory");
      }
    },
    async rmdir(path) {
      const { directory, name } = await parentAt(path);
      const child = await directory.getDirectoryHandle(name).catch(() => {
        throw fsError("ENOENT", path, "Directory is unavailable");
      });
      for await (const _entry of child.values()) {
        throw fsError("ENOTEMPTY", path, "Directory is not empty");
      }
      await directory.removeEntry(name);
    },
    async rm(path, options = {}) {
      const { directory, name } = await parentAt(path);
      try {
        const target = await directory.getDirectoryHandle(name);
        if (options.recursive) await removeTree(target);
      } catch {
        // Files and missing entries are both handled by removeEntry below.
      }
      try {
        await directory.removeEntry(name);
        forgetModes(path, true);
      } catch (error) {
        if (!options.force) throw fsError("ENOENT", path, error?.message ?? "Entry is unavailable");
      }
    },
    async unlink(path) {
      const { directory, name } = await parentAt(path);
      try {
        const handle = await directory.getFileHandle(name);
        if (handle.kind !== "file") throw fsError("EISDIR", path, "Cannot unlink a directory");
        await directory.removeEntry(name);
        forgetModes(path);
      } catch (error) {
        if (typeof error?.code === "string") throw error;
        throw fsError("ENOENT", path, "File is unavailable");
      }
    },
    async stat(path) {
      const { handle, kind } = await handleAt(path);
      return stats(kind, kind === "file" ? await handle.getFile() : undefined, path);
    },
    async lstat(path) {
      return this.stat(path);
    },
    async readdir(path) {
      const directory = await directoryAt(path);
      const names = [];
      for await (const name of directory.keys()) names.push(name);
      return names;
    },
    async readlink(path) {
      if (modes.get(key(path)) !== 0o120000) throw fsError("EINVAL", path, "Not a symbolic link");
      return this.readFile(path);
    },
    async symlink(target, path) {
      await this.writeFile(path, target);
      modes.set(key(path), 0o120000);
    },
  },
};

function kind(head, value) {
  if (head === 0 && value !== 0) return "added";
  if (value === 0) return "deleted";
  return "modified";
}

function mapStatus([path, head, worktree, stage]) {
  const staged = stage !== head;
  const unstaged = worktree !== stage;
  return {
    path,
    staged: staged ? kind(head, stage) : null,
    unstaged: unstaged ? kind(stage, worktree) : null,
    head,
    worktree,
    stage,
  };
}

async function isRepository() {
  try {
    await fs.promises.stat(GITDIR);
    return true;
  } catch {
    return false;
  }
}

// Reads index stats and modes before Git examines the worktree. Call it before
// any isomorphic-git command that stats worktree files, and outside index locks.
async function loadIndex() {
  if (indexLoaded) return;
  const loadedStats = new Map();
  const loadedModes = new Map();
  try {
    await git.walk({
      fs,
      dir: DIR,
      cache,
      trees: [git.STAGE()],
      map: async (path, [entry]) => {
        const stat = await entry?.stat();
        if (!stat) return;
        loadedStats.set(path, stat);
        if (stat.mode === 0o100755 || stat.mode === 0o120000) loadedModes.set(path, stat.mode);
      },
    });
  } catch {
    // New repositories have no index yet.
  }
  indexStats = loadedStats;
  modes = loadedModes;
  indexLoaded = true;
}

// Index stats change after Git updates the index; modes stay valid until reload.
function indexChanged() {
  indexLoaded = false;
}

// Clears worktree state when an operation starts or moves to another directory.
function resetWorktreeState() {
  cache = {};
  indexStats = new Map();
  modes = new Map();
  indexLoaded = false;
  forceWorktreeScan = true;
}

async function repository(request = {}) {
  if (
    request?.revision !== undefined &&
    observedWorkspaceRevision !== undefined &&
    request.revision !== observedWorkspaceRevision
  ) {
    forceWorktreeScan = true;
  }
  if (request?.revision !== undefined) observedWorkspaceRevision = request.revision;
  if (!(await isRepository()))
    return {
      initialized: false,
      branch: null,
      branches: [],
      remotes: [],
      changes: [],
      commits: [],
      author_name: null,
      author_email: null,
      upstream: null,
      ahead: 0,
      behind: 0,
    };
  await loadIndex();
  const [matrix, branch, branches, remotes, authorName, authorEmail] = await Promise.all([
    git.statusMatrix({ fs, dir: DIR, cache }),
    git.currentBranch({ fs, dir: DIR, cache, fullname: false }),
    git.listBranches({ fs, dir: DIR, cache }),
    git.listRemotes({ fs, dir: DIR, cache }),
    git.getConfig({ fs, dir: DIR, cache, path: "user.name" }),
    git.getConfig({ fs, dir: DIR, cache, path: "user.email" }),
  ]);
  for (const remote of remotes) {
    remote.push_url =
      (await git.getConfig({ fs, dir: DIR, path: `remote.${remote.remote}.pushurl` })) ?? null;
  }
  forceWorktreeScan = false;
  indexChanged();
  if (branch && !branches.includes(branch)) branches.unshift(branch);
  let commits = [];
  try {
    commits = (await git.log({ fs, dir: DIR, cache, depth: 100 })).map(({ oid, commit }) => ({
      oid,
      short_oid: oid.slice(0, 7),
      subject: commit.message.split("\n", 1)[0],
      message: commit.message,
      parents: commit.parent,
      author_name: commit.author.name,
      author_email: commit.author.email,
      timestamp: commit.author.timestamp,
      date: new Date(commit.author.timestamp * 1000).toLocaleString(),
    }));
  } catch {
    // An initialized repository has no log before its first commit.
  }
  let upstream = null;
  let ahead = 0;
  let behind = 0;
  if (branch) {
    const remoteName = await git.getConfig({
      fs,
      dir: DIR,
      cache,
      path: `branch.${branch}.remote`,
    });
    const mergeRef = await git.getConfig({
      fs,
      dir: DIR,
      cache,
      path: `branch.${branch}.merge`,
    });
    if (remoteName && mergeRef) {
      const remoteBranch = mergeRef.replace("refs/heads/", "");
      upstream = `${remoteName}/${remoteBranch}`;
      const upstreamRef =
        remoteName === "." ? mergeRef : `refs/remotes/${remoteName}/${remoteBranch}`;
      try {
        const [localLog, remoteLog] = await Promise.all([
          git.log({ fs, dir: DIR, cache, ref: branch, depth: 1_000 }),
          git.log({ fs, dir: DIR, cache, ref: upstreamRef, depth: 1_000 }),
        ]);
        const local = new Set(localLog.map((entry) => entry.oid));
        const remote = new Set(remoteLog.map((entry) => entry.oid));
        ahead = localLog.filter((entry) => !remote.has(entry.oid)).length;
        behind = remoteLog.filter((entry) => !local.has(entry.oid)).length;
      } catch {
        // The upstream may not have been fetched in this browser yet.
      }
    }
  }
  return {
    initialized: true,
    branch,
    branches,
    remotes,
    changes: await mapLimited(
      matrix.map(mapStatus).filter((change) => change.staged || change.unstaged),
      COUNT_CONCURRENCY,
      async (change) => {
        const staged = change.staged ? await changeCounts(change.path, "staged") : [0, 0];
        const unstaged = change.unstaged ? await changeCounts(change.path, "worktree") : [0, 0];
        return {
          ...change,
          staged_additions: staged[0],
          staged_deletions: staged[1],
          unstaged_additions: unstaged[0],
          unstaged_deletions: unstaged[1],
        };
      },
    ),
    commits,
    author_name: authorName,
    author_email: authorEmail,
    upstream,
    ahead,
    behind,
  };
}

async function init(defaultBranch = "main") {
  await git.init({ fs, dir: DIR, cache, defaultBranch });
  return repository();
}

async function stage(paths) {
  await loadIndex();
  for (const path of paths) {
    const row = (await git.statusMatrix({ fs, dir: DIR, cache, filepaths: [path] }))[0];
    // git.add records the mode the worktree reports, which is the indexed mode.
    if (row?.[2] === 0) await git.remove({ fs, dir: DIR, cache, filepath: path });
    else await git.add({ fs, dir: DIR, cache, filepath: path });
  }
  indexChanged();
  return repository();
}

async function unstage(paths) {
  await loadIndex();
  for (const path of paths) {
    const row = (await git.statusMatrix({ fs, dir: DIR, cache, filepaths: [path] }))[0];
    if (!row) continue;
    const head = row[1] === 0 ? undefined : await blobAt(git.TREE({ ref: "HEAD" }), path);
    // Restore HEAD's blob and mode; git.resetIndex would record a regular file.
    if (head)
      await git.updateIndex({
        fs,
        dir: DIR,
        cache,
        filepath: path,
        oid: head.oid,
        mode: head.mode,
        add: true,
      });
    else await git.remove({ fs, dir: DIR, cache, filepath: path });
  }
  indexChanged();
  return repository();
}

async function discard(paths) {
  await loadIndex();
  for (const path of paths) {
    const row = (await git.statusMatrix({ fs, dir: DIR, cache, filepaths: [path] }))[0];
    if (!row) continue;
    if (row[3] === 0) {
      try {
        await fs.promises.unlink(`/${path}`);
      } catch {
        // The untracked file may already have been removed.
      }
    } else {
      const segments = parts(path);
      segments.pop();
      await directoryAt(`/${segments.join("/")}`, true);
      await fs.promises.writeFile(`/${path}`, await stageContent(path));
    }
  }
  indexChanged();
  return repository();
}

async function commit({ message, amend = false }) {
  const name = identity.name || (await git.getConfig({ fs, dir: DIR, path: "user.name" }));
  const email = identity.email || (await git.getConfig({ fs, dir: DIR, path: "user.email" }));
  if (!name || !email)
    throw new Error("Set your author name and email in Git connection settings before committing.");
  await git.setConfig({ fs, dir: DIR, cache, path: "user.name", value: name });
  await git.setConfig({ fs, dir: DIR, cache, path: "user.email", value: email });
  const oid = await git.commit({
    fs,
    dir: DIR,
    cache,
    message,
    amend,
    author: amend ? undefined : { name, email },
    committer: { name, email },
  });
  indexChanged();
  return { oid, repository: await repository() };
}

async function headContent(path) {
  try {
    const oid = await git.resolveRef({ fs, dir: DIR, gitdir: GITDIR, cache, ref: "HEAD" });
    return new Uint8Array((await git.readBlob({ fs, dir: DIR, cache, oid, filepath: path })).blob);
  } catch {
    return new Uint8Array();
  }
}

async function blobAt(tree, path) {
  let found;
  await git.walk({
    fs,
    dir: DIR,
    cache,
    trees: [tree],
    map: async (filepath, [entry]) => {
      if (filepath === path && (await entry?.type()) === "blob")
        found = { oid: await entry.oid(), mode: await entry.mode() };
      // Returning null prunes a directory, including the repository root.
      // Visit the target's ancestors so nested entries can be read.
      return filepath === "." || path.startsWith(`${filepath}/`) ? undefined : null;
    },
  });
  return found;
}

async function stageContent(path) {
  const entry = await blobAt(git.STAGE(), path);
  if (!entry) return new Uint8Array();
  return new Uint8Array((await git.readBlob({ fs, dir: DIR, cache, oid: entry.oid })).blob);
}

async function worktreeContent(path) {
  try {
    return new Uint8Array(await fs.promises.readFile(`/${path}`));
  } catch {
    return new Uint8Array();
  }
}

// Line counts read up to three versions of each changed file. Bound the work so
// a refresh stays responsive with large files or many changes.
const COUNT_CONCURRENCY = 8;
const MAX_COUNTED_CHARACTERS = 2_000_000;
const MAX_EDIT_DISTANCE = 4_000;

async function mapLimited(items, limit, task) {
  const results = Array.from({ length: items.length });
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

async function changeCounts(path, area) {
  const result = await diff(path, area);
  // Very large text files are left uncounted, like binary files.
  if (result.before.length + result.after.length > MAX_COUNTED_CHARACTERS) return [0, 0];
  return lineCounts(result);
}

// Myers shortest edit distance counts changed lines without counting unchanged
// lines between separate edits. Keep only the frontier, not the edit history.
function lineCounts({ before, after, binary }) {
  if (binary || before === after) return [0, 0];
  let left = before.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  let right = after.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  // Unchanged leading and trailing lines do not affect the counts.
  let start = 0;
  while (start < left.length && start < right.length && left[start] === right[start]) start++;
  let leftEnd = left.length;
  let rightEnd = right.length;
  while (leftEnd > start && rightEnd > start && left[leftEnd - 1] === right[rightEnd - 1]) {
    leftEnd--;
    rightEnd--;
  }
  left = left.slice(start, leftEnd);
  right = right.slice(start, rightEnd);
  if (!left.length || !right.length) return [right.length, left.length];
  const limit = Math.min(left.length + right.length, MAX_EDIT_DISTANCE);
  // frontier[limit + k] is the furthest x reached on diagonal k = x - y.
  const frontier = new Int32Array(2 * limit + 3);
  for (let distance = 0; distance <= limit; distance++) {
    for (let diagonal = -distance; diagonal <= distance; diagonal += 2) {
      const index = limit + 1 + diagonal;
      let x =
        diagonal === -distance ||
        (diagonal !== distance && frontier[index - 1] < frontier[index + 1])
          ? frontier[index + 1]
          : frontier[index - 1] + 1;
      let y = x - diagonal;
      while (x < left.length && y < right.length && left[x] === right[y]) {
        x++;
        y++;
      }
      frontier[index] = x;
      if (x >= left.length && y >= right.length) {
        const additions = (distance + right.length - left.length) / 2;
        return [additions, distance - additions];
      }
    }
  }
  // Mostly rewritten files: count every line that differs at either end.
  return [right.length, left.length];
}

async function diff(path, area) {
  const before = area === "staged" ? await headContent(path) : await stageContent(path);
  const after = area === "staged" ? await stageContent(path) : await worktreeContent(path);
  const binary = before.subarray(0, 8_000).includes(0) || after.subarray(0, 8_000).includes(0);
  return {
    path,
    binary,
    before: binary ? "" : decoder.decode(before),
    after: binary ? "" : decoder.decode(after),
  };
}

async function checkout(ref) {
  await loadIndex();
  await git.checkout({ fs, dir: DIR, cache, ref });
  indexChanged();
  return repository();
}

async function createBranch({ ref, startPoint, checkout: switchToBranch }) {
  const object = startPoint
    ? await git.resolveRef({ fs, dir: DIR, cache, ref: startPoint })
    : undefined;
  await git.branch({ fs, dir: DIR, cache, ref, object });
  if (switchToBranch) {
    await loadIndex();
    await git.checkout({ fs, dir: DIR, cache, ref });
  }
  indexChanged();
  return repository();
}

async function renameBranch({ oldref, ref }) {
  await git.renameBranch({ fs, dir: DIR, cache, oldref, ref, checkout: true });
  // Like native Git, keep the branch's upstream under its new name.
  for (const setting of ["remote", "merge"]) {
    const value = await git.getConfig({ fs, dir: DIR, path: `branch.${oldref}.${setting}` });
    if (value === undefined) continue;
    await git.setConfig({ fs, dir: DIR, path: `branch.${ref}.${setting}`, value });
    await git.setConfig({ fs, dir: DIR, path: `branch.${oldref}.${setting}`, value: undefined });
  }
  indexChanged();
  return repository();
}

async function deleteBranch({ ref, force }) {
  const current = await git.currentBranch({ fs, dir: DIR, cache });
  if (current === ref) throw new Error("Cannot delete the current branch.");
  if (!force) {
    const oid = await git.resolveRef({ fs, dir: DIR, cache, ref });
    const head = await git.resolveRef({ fs, dir: DIR, cache, ref: "HEAD" });
    if (
      oid !== head &&
      !(await git.isDescendent({ fs, dir: DIR, cache, oid: head, ancestor: oid }))
    ) {
      throw new Error(
        "The branch is not merged. Use force deletion only if you intend to discard it.",
      );
    }
  }
  await git.deleteBranch({ fs, dir: DIR, cache, ref });
  indexChanged();
  return repository();
}

function httpsUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Enter a valid HTTPS URL.");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error(
      "Use an HTTPS URL without embedded credentials, query parameters, or fragments.",
    );
  }
  return url;
}

function configure(settings) {
  const origin = httpsUrl(settings.origin).origin;
  const proxy = settings.proxy.trim();
  if (proxy) httpsUrl(proxy);
  if (/[^\x20-\x7e]/.test(settings.username + settings.token) || settings.username.includes(":")) {
    throw new Error("Invalid Git credentials.");
  }
  connections.set(origin, { proxy, username: settings.username.trim(), token: settings.token });
  identity = { name: settings.name.trim(), email: settings.email.trim() };
  return true;
}

// Git operations share one queue, so a stalled connection would block every
// later operation. Uploads are sent whole before the server can respond.
export const networkTimeouts = { response: 90_000, upload: 10 * 60_000 };
const STALLED = "The Git server stopped responding. Check the connection and try again.";

// isomorphic-git reads a failed response stream as a complete one. Remember
// the failure so the operation reports it instead of a partial result.
let transportError;

function checkTransport() {
  if (transportError) throw transportError;
}

// Aborts the request when no response bytes arrive for networkTimeouts.response.
async function* watchedBody(body, wait, stalled, stop) {
  const iterator = body[Symbol.asyncIterator]?.() ?? body;
  try {
    while (true) {
      wait(networkTimeouts.response);
      let next;
      try {
        next = await iterator.next();
      } catch (error) {
        transportError ??= stalled.aborted ? new Error(STALLED) : error;
        throw transportError;
      }
      stop();
      if (next.done) return;
      yield next.value;
    }
  } finally {
    stop();
  }
}

function network(url) {
  const target = httpsUrl(url);
  // Smart HTTP paths are appended to the repository URL.
  target.pathname = target.pathname.replace(/\/+$/, "");
  const settings = connections.get(target.origin) ?? {};
  const signal = cancellation;
  const useGitHubRelay =
    !settings.proxy &&
    target.origin === "https://github.com" &&
    globalThis.document?.querySelector('meta[name="syntaxis-github-git"]');
  return {
    url: target.href,
    // Empty overrides any proxy imported in a repository's .git/config.
    corsProxy: settings.proxy || "",
    http: {
      async request(request) {
        signal?.throwIfAborted();
        const stalled = new AbortController();
        const requestSignal = signal ? AbortSignal.any([signal, stalled.signal]) : stalled.signal;
        let timer;
        const stop = () => clearTimeout(timer);
        const wait = (milliseconds) => {
          stop();
          timer = setTimeout(() => stalled.abort(), milliseconds);
        };
        let requestUrl = request.url;
        if (useGitHubRelay) {
          const upstream = new URL(requestUrl);
          const relay = new URL("/api/github-git", globalThis.location.origin);
          relay.searchParams.set("path", upstream.pathname);
          const service = upstream.searchParams.get("service");
          if (service) relay.searchParams.set("service", service);
          requestUrl = relay.href;
        }
        // Never follow redirects with credentials or browser cookies.
        let response;
        wait(request.body ? networkTimeouts.upload : networkTimeouts.response);
        try {
          response = await http.request({
            ...request,
            url: requestUrl,
            signal: requestSignal,
            fetchOptions: {
              credentials: "omit",
              redirect: "error",
              signal: requestSignal,
            },
          });
        } catch {
          stop();
          signal?.throwIfAborted();
          if (stalled.signal.aborted) throw new Error(STALLED);
          throw new Error(
            useGitHubRelay
              ? "Could not reach the GitHub relay."
              : "Git connection failed. Check the HTTPS URL and trusted CORS proxy in Git connection settings.",
          );
        }
        stop();
        if (useGitHubRelay && response.statusCode === 413) {
          throw new Error(
            "This transfer exceeds the GitHub relay's upload limit. Use a trusted proxy with a larger limit or push from native Git.",
          );
        }
        response.body = watchedBody(response.body, wait, stalled.signal, stop);
        return response;
      },
    },
    onAuth: () => {
      if (!settings.token)
        throw new Error(
          "Authentication required. Add a token for this host in Git connection settings.",
        );
      return { username: settings.username || "x-access-token", password: settings.token };
    },
    onAuthFailure: () => {
      throw new Error("Git authentication failed. Check the token and repository permissions.");
    },
  };
}

async function remoteUrl(remote, push = false) {
  const url =
    (push && (await git.getConfig({ fs, dir: DIR, path: `remote.${remote}.pushurl` }))) ||
    (await git.getConfig({ fs, dir: DIR, path: `remote.${remote}.url` }));
  if (!url) throw new Error("The remote has no URL.");
  return url;
}

async function saveRemote({ previous_name, name, fetch_url, push_url }) {
  if (!/^[\w-]+$/.test(name))
    throw new Error("Use letters, numbers, underscores, or hyphens for the remote name.");
  httpsUrl(fetch_url);
  if (push_url) httpsUrl(push_url);
  if (previous_name && previous_name !== name) {
    throw new Error(
      "Browser Git cannot rename a remote yet. Add the new remote and publish the branch before removing the old one.",
    );
  }
  await git.addRemote({ fs, dir: DIR, remote: name, url: fetch_url, force: !!previous_name });
  await git.setConfig({
    fs,
    dir: DIR,
    path: `remote.${name}.pushurl`,
    value: push_url || undefined,
  });
  return true;
}

async function fetchRemote(remote) {
  await git.fetch({ fs, dir: DIR, cache, remote, ...network(await remoteUrl(remote)) });
  checkTransport();
  return { message: `Fetched ${remote}.` };
}

async function upstream() {
  const ref = await git.currentBranch({ fs, dir: DIR, cache });
  if (!ref) throw new Error("Switch to a branch before synchronizing.");
  const remote = await git.getConfig({ fs, dir: DIR, path: `branch.${ref}.remote` });
  const merge = await git.getConfig({ fs, dir: DIR, path: `branch.${ref}.merge` });
  if (!remote || !merge) throw new Error("Publish this branch to set its upstream first.");
  return { ref, remote, remoteRef: merge.replace(/^refs\/heads\//, "") };
}

async function pull() {
  const { ref, remote, remoteRef } = await upstream();
  await loadIndex();
  const matrix = await git.statusMatrix({ fs, dir: DIR, cache });
  // Untracked files may stay; checkout refuses to replace one with an incoming file.
  const tracked = matrix.filter(([, head, , stage]) => head !== 0 || stage !== 0);
  if (tracked.some(([, head, worktree, stage]) => head !== worktree || worktree !== stage)) {
    throw new Error("Commit or discard local changes before pulling.");
  }
  const branch = `refs/heads/${ref}`;
  const checkedOut = await git.resolveRef({ fs, dir: DIR, cache, ref: branch });
  try {
    await git.fastForward({
      fs,
      dir: DIR,
      cache,
      ref,
      remote,
      remoteRef,
      ...network(await remoteUrl(remote)),
    });
    checkTransport();
  } catch (error) {
    // isomorphic-git moves the branch before it checks out the new commit.
    // When checkout fails, keep the branch on the commit in the worktree.
    const current = await git.resolveRef({ fs, dir: DIR, ref: branch }).catch(() => checkedOut);
    if (current !== checkedOut)
      await git.writeRef({ fs, dir: DIR, ref: branch, value: checkedOut, force: true });
    throw error;
  } finally {
    indexChanged();
  }
  return { message: "Pulled upstream changes (fast-forward only)." };
}

async function push({ publish, force_with_lease = false } = {}) {
  if (force_with_lease) throw new Error("Force-with-lease is unavailable in browser Git.");
  let target;
  if (publish) {
    const ref = await git.currentBranch({ fs, dir: DIR, cache });
    if (!ref) throw new Error("Switch to a branch before publishing.");
    target = { ref, remote: publish, remoteRef: ref };
  } else target = await upstream();
  const result = await git.push({
    fs,
    dir: DIR,
    cache,
    ...target,
    ...network(await remoteUrl(target.remote, true)),
    force: false,
  });
  checkTransport();
  const rejected = Object.entries(result.refs ?? {}).filter(([, status]) => !status.ok);
  if (!result.ok || rejected.length) {
    const reasons = rejected
      .map(([ref, status]) => `${ref.replace(/^refs\/heads\//, "")}: ${status.error || "rejected"}`)
      .join("; ");
    throw new Error(
      `The remote rejected the push${reasons ? ` (${reasons})` : ""}. Check branch protection and repository permissions.`,
    );
  }
  if (publish) {
    await git.setConfig({
      fs,
      dir: DIR,
      path: `branch.${target.ref}.remote`,
      value: target.remote,
    });
    await git.setConfig({
      fs,
      dir: DIR,
      path: `branch.${target.ref}.merge`,
      value: `refs/heads/${target.remoteRef}`,
    });
  }
  return { message: "Pushed branch successfully." };
}

async function history({ offset, limit }) {
  return (await git.log({ fs, dir: DIR, cache, depth: offset + limit }))
    .slice(offset)
    .map(({ oid, commit }) => ({
      oid,
      short_oid: oid.slice(0, 7),
      parents: commit.parent,
      subject: commit.message.split("\n")[0],
      message: commit.message,
      author_name: commit.author.name,
      author_email: commit.author.email,
      timestamp: commit.author.timestamp,
    }));
}

async function commitMessage(ref) {
  const oid = await git.resolveRef({ fs, dir: DIR, cache, ref });
  return (await git.readCommit({ fs, dir: DIR, cache, oid })).commit.message;
}

async function commitDetail(ref) {
  const oid = await git.resolveRef({ fs, dir: DIR, cache, ref });
  const { commit: detail } = await git.readCommit({ fs, dir: DIR, cache, oid });
  const hasParent = detail.parent.length > 0;
  const patches = [];
  let additions = 0;
  let deletions = 0;
  const trees = hasParent
    ? [git.TREE({ ref: detail.parent[0] }), git.TREE({ ref: oid })]
    : [git.TREE({ ref: oid })];
  await git.walk({
    fs,
    dir: DIR,
    cache,
    trees,
    map: async (path, entries) => {
      if (path === ".") return;
      let [before, after] = hasParent ? entries : [undefined, entries[0]];
      // Directories are walked into; a file that replaces one is an addition.
      if ((await before?.type()) === "tree") before = undefined;
      if ((await after?.type()) === "tree") after = undefined;
      if (!before && !after) return;
      const [beforeOid, afterOid] = [await before?.oid(), await after?.oid()];
      const [beforeMode, afterMode] = [await before?.mode(), await after?.mode()];
      if (beforeOid === afterOid && beforeMode === afterMode) return;
      let patch = `diff --git a/${path} b/${path}\n`;
      if (before && after && beforeMode !== afterMode)
        patch += `old mode ${beforeMode.toString(8)}\nnew mode ${afterMode.toString(8)}\n`;
      // A submodule entry names a commit in another repository; never read it here.
      const submodule = (await before?.type()) === "commit" || (await after?.type()) === "commit";
      const left = (!submodule && (await before?.content())) || new Uint8Array();
      const right = (!submodule && (await after?.content())) || new Uint8Array();
      if (submodule) {
        patch += `Submodule ${path} ${beforeOid?.slice(0, 7) ?? "0000000"}..${afterOid?.slice(0, 7) ?? "0000000"}\n`;
      } else if (beforeOid === afterOid) {
        // Only the mode changed.
      } else if (left.includes(0) || right.includes(0)) {
        patch += `Binary files differ: ${path}\n`;
      } else {
        const lines = (bytes) => decoder.decode(bytes).match(/[^\n]*\n|[^\n]+$/g) ?? [];
        const oldLines = lines(left);
        const newLines = lines(right);
        let start = 0;
        while (
          start < oldLines.length &&
          start < newLines.length &&
          oldLines[start] === newLines[start]
        )
          start++;
        let oldEnd = oldLines.length;
        let newEnd = newLines.length;
        while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
          oldEnd--;
          newEnd--;
        }
        const removed = oldEnd - start;
        const added = newEnd - start;
        additions += added;
        deletions += removed;
        patch += `--- ${before ? `a/${path}` : "/dev/null"}\n+++ ${after ? `b/${path}` : "/dev/null"}\n`;
        if (removed || added) {
          patch += `@@ -${removed ? start + 1 : start},${removed} +${added ? start + 1 : start},${added} @@\n`;
          const marked = (line, mark) =>
            `${mark}${line}${line.endsWith("\n") ? "" : "\n\\ No newline at end of file\n"}`;
          patch += oldLines
            .slice(start, oldEnd)
            .map((line) => marked(line, "-"))
            .join("");
          patch += newLines
            .slice(start, newEnd)
            .map((line) => marked(line, "+"))
            .join("");
        }
      }
      patches.push({ path, patch });
    },
  });
  patches.sort((a, b) => a.path.localeCompare(b.path));
  return {
    commit: {
      oid,
      short_oid: oid.slice(0, 7),
      parents: detail.parent,
      author_name: detail.author.name,
      author_email: detail.author.email,
      authored_unix_seconds: detail.author.timestamp,
      subject: detail.message.split("\n")[0],
    },
    patch: patches.map((entry) => entry.patch).join(""),
    files_changed: patches.length,
    additions,
    deletions,
  };
}

function exclusive(operation, root) {
  const requestedRoot =
    root ?? globalThis.__SYNTAXIS_BROWSER_WORKSPACE_ROOT__ ?? navigator.storage.getDirectory();
  const run = queue.then(async () => {
    operationRoot = await requestedRoot;
    transportError = undefined;
    resetWorktreeState();
    try {
      return await operation();
    } finally {
      operationRoot = undefined;
      cancellation = undefined;
    }
  });
  queue = run.catch(() => {});
  return run;
}

async function isCompleteClone(directory) {
  try {
    await (await directory.getDirectoryHandle(".git")).getFileHandle("syntaxis-complete");
    return true;
  } catch {
    return false;
  }
}

// Private clones are marked complete when they finish. A private folder without
// the marker was left by an interrupted clone and is hidden from Home; replace it.
async function createCloneDirectory(parent, name, replaceIncomplete = false) {
  const destinationExists = () =>
    new Error("The destination already exists. Choose a different folder name.");
  let existing;
  try {
    existing = await parent.getDirectoryHandle(name);
  } catch (error) {
    if (error.name === "TypeMismatchError") throw destinationExists();
    if (error.name !== "NotFoundError") throw error;
  }
  if (existing && !(replaceIncomplete && !(await isCompleteClone(existing))))
    throw destinationExists();
  if (existing) await parent.removeEntry(name, { recursive: true });
  const directory = await parent.getDirectoryHandle(name, { create: true });
  for await (const _name of directory.keys()) throw destinationExists();
  return directory;
}

function startClone(request, localParent, registerLocalClone) {
  httpsUrl(request.url);
  if (request.mode === "blobless")
    throw new Error("Blobless clones are unavailable in browser Git.");
  const name = request.directory_name;
  if (request.destination_parent !== "/" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(name ?? "")) {
    throw new Error("Use a destination such as /my-project (one folder, up to 100 characters).");
  }
  const id = crypto.randomUUID();
  const controller = new AbortController();
  const state = { controller, phase: "preparing", percent: null, done: false, error: null, name };
  clones.set(id, state);
  const cloneInto = async (projects, directory) => {
    operationRoot = directory;
    resetWorktreeState();
    try {
      await git.clone({
        fs,
        dir: DIR,
        cache,
        ...network(request.url),
        depth: request.mode === "shallow" ? 1 : undefined,
        singleBranch: request.mode === "shallow",
        nonBlocking: true,
        onProgress: ({ phase, loaded, total }) => {
          controller.signal.throwIfAborted();
          state.phase =
            phase === "Receiving objects"
              ? "receiving"
              : phase === "Resolving deltas"
                ? "resolving"
                : "checking_out";
          state.percent = total ? Math.min(100, Math.floor((loaded / total) * 100)) : null;
        },
      });
      controller.signal.throwIfAborted();
      checkTransport();
      await git.setConfig({ fs, dir: DIR, path: "http.corsProxy", value: undefined });
      controller.signal.throwIfAborted();
      state.phase = "finalizing";
      state.percent = null;
      if (localParent) {
        state.slug = await registerLocalClone(directory);
      } else {
        await fs.promises.writeFile("/.git/syntaxis-complete", "1");
      }
    } catch (error) {
      // Only this operation's newly created directory is removed.
      await projects.removeEntry(name, { recursive: true }).catch(() => {});
      throw error;
    }
  };
  exclusive(async () => {
    cancellation = controller.signal;
    const { signal } = controller;
    signal.throwIfAborted();
    if (localParent) {
      // The same lock guards local projects created from the New project dialog.
      const create = () => createCloneDirectory(localParent, name);
      return cloneInto(
        localParent,
        await navigator.locks.request("syntaxis:new-project", { signal }, create),
      );
    }
    const root = await navigator.storage.getDirectory();
    const projects = await root.getDirectoryHandle(PROJECTS, { create: true });
    // Hold the name for the whole clone so no other tab replaces it as interrupted.
    return navigator.locks.request(`syntaxis:private-clone:${name}`, { signal }, async () =>
      cloneInto(projects, await createCloneDirectory(projects, name, true)),
    );
  }).then(
    () => {
      state.done = true;
    },
    (error) => {
      state.error = controller.signal.aborted ? "Clone cancelled." : safeError(error);
      state.done = true;
    },
  );
  return id;
}

const storageErrors = {
  QuotaExceededError: "Browser storage is full. Free space or remove unused projects.",
  NotAllowedError: "The browser denied access to the project folder. Reopen it and allow access.",
  NoModificationAllowedError: "The file is locked by another tab or app. Close it and try again.",
  InvalidStateError: "A project file changed during the operation. Try again.",
};

function errorMessage(error) {
  if (error?.code === "MultipleGitError" && error.errors?.length) {
    const more = error.errors.length - 1;
    return `${errorMessage(error.errors[0])}${more ? ` (${more} more error${more === 1 ? "" : "s"})` : ""}`;
  }
  switch (error?.code) {
    case "CheckoutConflictError":
      return `These files would be overwritten: ${error.data.filepaths.join(", ")}. Commit, discard, or move them, then try again.`;
    case "FastForwardError":
      return "The branch and its upstream have diverged. Browser Git only fast-forwards; merge or rebase in the terminal.";
    case "PushRejectedError":
      return error.data?.reason === "tag-exists"
        ? "The remote already has this tag."
        : "The remote has commits that this branch does not. Pull, then push again.";
  }
  if (error instanceof DOMException && storageErrors[error.name]) return storageErrors[error.name];
  return error?.message ?? "Browser Git operation failed.";
}

function safeError(error) {
  let message = errorMessage(error);
  for (const connection of connections.values()) {
    if (connection.token) {
      message = message.replaceAll(connection.token, "[redacted]");
      message = message.replaceAll(encodeURIComponent(connection.token), "[redacted]");
      message = message.replaceAll(
        btoa(`${connection.username || "x-access-token"}:${connection.token}`),
        "[redacted]",
      );
    }
  }
  return message;
}

const operations = {
  repository,
  init,
  stage,
  unstage,
  discard,
  commit,
  diff,
  checkout,
  createBranch,
  renameBranch,
  deleteBranch,
  configure,
  saveRemote,
  removeRemote: async (remote) => {
    await git.deleteRemote({ fs, dir: DIR, remote });
    return true;
  },
  check: async (url) => {
    await git.getRemoteInfo({ ...network(url) });
    checkTransport();
    return true;
  },
  fetchRemote,
  fetch: async () => {
    for (const { remote } of await git.listRemotes({ fs, dir: DIR })) await fetchRemote(remote);
    return { message: "Fetched all remotes." };
  },
  pull,
  push,
  history,
  commitMessage,
  commitDetail,
};

globalThis.SyntaxisBrowserGit = {
  version: 1,
  ...Object.fromEntries(
    Object.entries(operations).map(([name, operation]) => [
      name,
      (...args) =>
        exclusive(() => operation(...args)).catch((error) => {
          throw new Error(safeError(error));
        }),
    ]),
  ),
  startClone(request) {
    return startClone(request);
  },
  startLocalClone(request, parent, register) {
    return startClone(request, parent, register);
  },
  async cloneStatus(id) {
    const state = clones.get(id);
    if (!state) throw new Error("Clone operation not found.");
    if (!state.done) await new Promise((resolve) => setTimeout(resolve, 150));
    const result = {
      done: state.done,
      error: state.error,
      name: state.name,
      slug: state.slug,
      cancelled: state.controller.signal.aborted,
      phase: state.phase,
      percent: state.percent,
    };
    return result;
  },
  finishClone(id) {
    if (clones.get(id)?.done) clones.delete(id);
    return true;
  },
  cancelClone(id) {
    const state = clones.get(id);
    if (state && !state.done && state.phase !== "finalizing") state.controller.abort();
    return true;
  },
};
