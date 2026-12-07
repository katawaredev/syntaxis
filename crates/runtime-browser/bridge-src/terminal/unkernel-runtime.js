import {
  closeGuestPreview,
  closeGuestPreviews,
  openGuestPreview,
  startPreviewProcess,
  stopPreviewProcess,
} from "./guest-preview.js";
import { GuestPi } from "./guest-pi.js";
import { clearNotification, notify, subscribeNotifications } from "./notifications.js";
import { createWorkspaceFs } from "./workspace-fs.js";
import { processTransport } from "./language-transport.js";
import { prepareToolchains, workspaceDependencies } from "./toolchains.mjs";

const ROOT = "/workspace";
const MAX_OUTPUT = 2 * 1024 * 1024;
const RELAY_KEY = "syntaxis.browser.terminal.wisp";
const ROOT_REGISTRY_LOCK = "syntaxis-unkernel:root-registry";
const DATA_DISK_VERSION = "v1";
const BOOT_STALL_MS = 180_000;
// The built-in Wisp relay accepts four concurrent streams per destination.
const npmEnvironment = { npm_config_maxsockets: "4" };
let current;
let starting = Promise.resolve();
let activeCommand;
let workspaceRevision = 0;

async function closeCurrent() {
  if (!current) return;
  const previous = current;
  // The default 3 s can end a flush started during heavy I/O, such as npm install.
  if (!(await previous.vm.sync({ timeout: 15_000 })))
    console.warn("Linux disk changes may not have been saved before closing the guest.");
  previous.vm.stop();
  await previous.vm.exited;
  previous.release();
  if (current === previous) current = undefined;
}

async function prepareWorkspaceDependencies(prepare) {
  try {
    await prepare();
  } catch (error) {
    // A blocked mount point should not prevent access to the terminal or AI.
    console.warn("Could not mount Linux node_modules:", error.message);
  }
}

globalThis.addEventListener?.("syntaxis-workspace-root-changed", () => {
  workspaceRevision++;
  // Stop processes attached to the previous folder immediately, without booting
  // Linux just because a user selected a folder in the file picker.
  starting = starting
    .then(async () => {
      const root =
        globalThis.__SYNTAXIS_BROWSER_WORKSPACE_ROOT__ ?? (await navigator.storage.getDirectory());
      if (current && !(await root.isSameEntry(current.root))) await closeCurrent();
    })
    .catch(() => {});
});

// Best effort: a page that is going away may not finish an IndexedDB flush.
globalThis.addEventListener?.("pagehide", () => {
  current?.fs.flush().catch(() => {});
  current?.vm.sync().catch(() => {});
});

const request = (value) =>
  new Promise((resolve, reject) => {
    value.onsuccess = () => resolve(value.result);
    value.onerror = () => reject(value.error);
  });

function openRootRegistry() {
  const opening = indexedDB.open("syntaxis-unkernel", 1);
  opening.onupgradeneeded = () => opening.result.createObjectStore("roots", { keyPath: "id" });
  return request(opening);
}

function activeRoot() {
  return globalThis.__SYNTAXIS_BROWSER_WORKSPACE_ROOT__ ?? navigator.storage.getDirectory();
}

// Opening a project dispatches a root change even when it reopens the same
// folder. Work started for a root stays valid while that root is still active.
async function checkWorkspace(revision, root) {
  if (revision === workspaceRevision) return;
  if (root && (await (await activeRoot()).isSameEntry(root))) return;
  throw new Error("The Linux workspace changed.");
}

async function registeredDisk(db, root, workspaceId) {
  const entries = await request(db.transaction("roots").objectStore("roots").getAll());
  for (const entry of entries) {
    if (entry.handle && (await root.isSameEntry(entry.handle))) return entry.id;
  }
  return entries.find((entry) => entry.workspaceId === workspaceId)?.id;
}

async function writeRootRegistry(db, write) {
  const tx = db.transaction("roots", "readwrite");
  const committed = new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error ?? new Error("Could not update the Linux disk registry"));
  });
  try {
    write(tx.objectStore("roots"));
  } catch (error) {
    await committed.catch(() => {});
    throw error;
  }
  await committed;
}

function isHandleCloneError(error) {
  return (
    error?.name === "DataCloneError" ||
    /object can(?:not| not) be cloned/i.test(error?.message ?? String(error))
  );
}

async function fallbackDiskName(workspaceId) {
  const bytes = new TextEncoder().encode(workspaceId);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const suffix = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `syntaxis-${suffix}`;
}

async function findDiskName(root, workspaceId) {
  // A workspace can be deleted while a terminal in another tab is starting.
  await root.keys().next();
  const db = await openRootRegistry();
  try {
    const existing = await registeredDisk(db, root, workspaceId);
    if (existing) return existing;
    const id = `syntaxis-${crypto.randomUUID()}`;
    try {
      await writeRootRegistry(db, (store) => store.put({ id, handle: root }));
      return id;
    } catch (error) {
      if (!isHandleCloneError(error)) throw error;
      // Some Safari builds cannot clone FileSystemDirectoryHandle into IndexedDB.
      // Keep a stable workspace-to-disk mapping using cloneable metadata instead.
      const fallbackId = await fallbackDiskName(workspaceId);
      await writeRootRegistry(db, (store) => store.put({ id: fallbackId, workspaceId }));
      return fallbackId;
    }
  } finally {
    db.close();
  }
}

function openDisk(root, workspaceId) {
  return navigator.locks.request(ROOT_REGISTRY_LOCK, async () => {
    const name = await findDiskName(root, workspaceId);
    let release;
    let locked;
    const acquired = new Promise((resolve, reject) => {
      locked = { resolve, reject };
    });
    // The SDK expects its caller to hold a one-tab disk lock.
    const lock = navigator.locks.request(
      `syntaxis-unkernel:${name}`,
      { ifAvailable: true },
      async (value) => {
        if (!value) {
          locked.reject(new Error("This workspace's Linux disk is open in another tab"));
          return;
        }
        await new Promise((resolve) => {
          release = resolve;
          locked.resolve();
        });
      },
    );
    lock.catch(locked.reject);
    await acquired;
    return { name, release };
  });
}

function removeWorkspaceData(root, workspaceId, filesFirst, remove) {
  const result = starting.then(async () => {
    if (current && (await root.isSameEntry(current.root))) await closeCurrent();
    await navigator.locks.request(ROOT_REGISTRY_LOCK, async () => {
      const db = await openRootRegistry();
      try {
        const name = await registeredDisk(db, root, workspaceId);
        if (!name) {
          await remove();
          return;
        }
        await navigator.locks.request(
          `syntaxis-unkernel:${name}`,
          { ifAvailable: true },
          async (lock) => {
            if (!lock)
              throw new Error("Close this project's Linux terminal in other tabs and try again.");
            const base = globalThis.SyntaxisUnkernelAssets;
            if (!base) throw new Error("Unkernel assets are unavailable");
            const sdk = await import(/* @vite-ignore */ `${base}/web.mjs`);
            // A rejected device-folder deletion must leave the saved guest disk intact.
            if (filesFirst) await remove();
            await sdk.resetDataDisk({ name, version: DATA_DISK_VERSION, backend: "idb" });
            await writeRootRegistry(db, (store) => store.delete(name));
            if (!filesFirst) await remove();
          },
        );
      } finally {
        db.close();
      }
    });
  });
  starting = result.catch(() => {});
  return result;
}

export function relayUrl(value) {
  const input = value.trim();
  if (!input) return "";
  const url = URL.parse(input);
  if (
    input.length > 2048 ||
    !url ||
    url.protocol !== "wss:" ||
    url.username ||
    url.password ||
    input.includes("#") ||
    url.href.includes(",")
  ) {
    throw new Error("Enter one wss:// relay URL without a username, password or fragment.");
  }
  return url.href;
}

async function settings(root) {
  const savedRelay = relayUrl(globalThis.localStorage.getItem(RELAY_KEY) ?? "");
  let file;
  try {
    file = await (
      await (await root.getDirectoryHandle(".syntaxis")).getFileHandle("unkernel.json")
    ).getFile();
  } catch (error) {
    if (error.name === "NotFoundError") return { wisp: savedRelay || undefined };
    throw error;
  }
  if (file.size > 8192) throw new Error(".syntaxis/unkernel.json exceeds 8 KiB");
  const value = JSON.parse(await file.text());
  if (
    !value ||
    Array.isArray(value) ||
    typeof value !== "object" ||
    Object.keys(value).some((key) => !["wisp", "memoryMiB"].includes(key))
  )
    throw new Error("unkernel.json accepts only wisp and memoryMiB");
  // Guest traffic goes through the relay. A cloned repository must not pick it,
  // so only Settings or the deployment choose one; the key stays accepted.
  if (value.wisp !== undefined)
    console.warn(
      "Ignoring wisp in .syntaxis/unkernel.json. Set the relay in Settings → Wisp relay.",
    );
  if (
    value.memoryMiB !== undefined &&
    (!Number.isInteger(value.memoryMiB) || value.memoryMiB < 128 || value.memoryMiB > 2048)
  )
    throw new Error("unkernel memoryMiB must be an integer between 128 and 2048");
  return { memoryMiB: value.memoryMiB, wisp: savedRelay || undefined };
}

export function deploymentRelayUrl(value) {
  const relay = relayUrl(value);
  if (!relay) return "";
  const url = new URL(relay);
  if (url.pathname === "/") url.pathname = "/wisp/";
  return url.href;
}

export function developmentRelayUrl(port, page) {
  if (
    page.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(page.hostname) ||
    !/^[1-9]\d{0,4}$/.test(port)
  )
    return "";
  return URL.parse(`ws://127.0.0.1:${port}/wisp/`)?.href ?? "";
}

function defaultRelay() {
  const port = globalThis.document.querySelector('meta[name="syntaxis-dev-wisp-port"]')?.content;
  const dev = port ? developmentRelayUrl(port, globalThis.location) : "";
  if (dev) return dev;
  const value = globalThis.document.querySelector('meta[name="syntaxis-demo-wisp"]')?.content ?? "";
  return deploymentRelayUrl(value);
}

async function networkSettings() {
  const root =
    globalThis.__SYNTAXIS_BROWSER_WORKSPACE_ROOT__ ?? (await navigator.storage.getDirectory());
  const config = await settings(root);
  return { relay: config.wisp ?? "", demo: defaultRelay() || null };
}

// Polls a relay that may be cold-starting. `stop` ends polling once the guest
// that asked for it fails to start or exits.
export async function waitForRelayHealth(health, local, stop) {
  const timeoutMs = local ? 3000 : 90_000;
  const deadline = performance.now() + timeoutMs;
  while (!stop.aborted) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) return false;
    try {
      const response = await fetch(health, {
        mode: "cors",
        cache: "no-store",
        signal: AbortSignal.any([
          stop,
          AbortSignal.timeout(Math.min(local ? 3000 : 10_000, remaining)),
        ]),
      });
      if (response.ok) return true;
    } catch {}
    if (local || stop.aborted) return false;
    const delay = Math.min(1000, deadline - performance.now());
    if (delay <= 0) return false;
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
  return false;
}

async function requireGuestNetwork(config, ensureRelayReady) {
  if (!config.wisp) {
    throw new Error(
      "Linux networking is unavailable. Use just serve-browser locally or configure a Wisp relay in Settings → Wisp relay, then reload.",
    );
  }
  if (ensureRelayReady && (await ensureRelayReady()) === false) {
    throw new Error(
      "The Wisp relay did not become ready. Check Settings → Wisp relay, then retry.",
    );
  }
}

function saveRelay(value) {
  const relay = relayUrl(value);
  globalThis.localStorage.setItem(RELAY_KEY, relay);
  return relay;
}

export async function ensureKernel(workspaceId) {
  // Boot/switch once even when the UI and agent ask for the kernel together.
  const revision = workspaceRevision;
  const requested = activeRoot();
  const result = starting.then(async () => {
    const root = await activeRoot();
    await checkWorkspace(revision, await requested);
    const existing = current;
    if (existing?.workspaceId === workspaceId && (await root.isSameEntry(existing.root))) {
      await prepareWorkspaceDependencies(existing.prepareDependencies);
      await checkWorkspace(revision, root);
      if (current === existing) return existing;
    }
    await checkWorkspace(revision, root);
    await closeCurrent();
    const configured = await settings(root);
    const fallbackRelay = defaultRelay();
    const config = { ...configured, wisp: configured.wisp || fallbackRelay || undefined };
    const base = globalThis.SyntaxisUnkernelAssets;
    if (!base) throw new Error("Unkernel assets are unavailable");
    const sdk = await import(/* @vite-ignore */ `${base}/web.mjs`);
    const support = await sdk.checkSupport();
    if (!support.ok)
      throw new Error(`This browser cannot run unkernel: ${support.problems.join("; ")}`);
    if (!globalThis.crossOriginIsolated)
      throw new Error("Unkernel requires cross-origin isolation (COOP/COEP headers)");
    let relayReady;
    let relayState;
    let probeRelay;
    const relayProbe = new AbortController();
    if (config.wisp && config.wisp === fallbackRelay) {
      const health = new URL("/health", config.wisp);
      const local = health.protocol === "ws:";
      health.protocol = local ? "http:" : "https:";
      probeRelay = () => {
        relayState = "checking";
        relayReady = waitForRelayHealth(health, local, relayProbe.signal).then((ready) => {
          relayState = ready ? "ready" : "failed";
          return ready;
        });
        return relayReady;
      };
      probeRelay();
    }
    const ensureRelayReady = async () => {
      if (!probeRelay) return undefined;
      if (relayState === "failed") probeRelay();
      return relayReady;
    };
    let disk;
    try {
      disk = await openDisk(root, workspaceId);
    } catch (error) {
      relayProbe.abort();
      throw error;
    }
    const { name, release } = disk;
    const changes = new Map();
    let timer;
    const flush = () => {
      clearTimeout(timer);
      timer = undefined;
      if (!changes.size) return;
      const batch = Array.from(changes, ([path, kind]) => ({ path, kind }));
      changes.clear();
      globalThis.dispatchEvent(
        new CustomEvent("syntaxis-unkernel-changes", { detail: { workspaceId, changes: batch } }),
      );
    };
    const fs = createWorkspaceFs(root, (path, kind) => {
      changes.set(path.replace(/^\//, ""), kind);
      if (changes.size >= 512) flush();
      else if (timer === undefined) timer = setTimeout(flush, 100);
    });
    // A boot without progress for this long is abandoned, so the queue of kernel
    // requests is not blocked until reload. Toolchain setup has its own limits.
    const boot = new AbortController();
    let bootTimer;
    let booted = false;
    const bootProgress = () => {
      clearTimeout(bootTimer);
      if (!booted) bootTimer = setTimeout(() => boot.abort(), BOOT_STALL_MS);
    };
    bootProgress();
    let diskProblem;
    let vm;
    try {
      vm = await sdk.createKernel({
        log: (message) => console.debug(message),
        onProgress: bootProgress,
        signal: boot.signal,
        onDiskError: (_index, error) => {
          console.warn("Linux disk save failed:", error);
          diskProblem ??= `Linux could not save changes (${error?.name ?? error}). Free browser storage, then reload.`;
        },
        worker: true,
        memoryMiB: config.memoryMiB ?? 512,
        memoryFallbackMiB: [256, 128],
        distro: `${base}/alpine.erofs`,
        disks: [
          { kind: "data", template: "bundled", backend: "idb", name, version: DATA_DISK_VERSION },
        ],
        mounts: { [ROOT]: fs },
        ...(config.wisp
          ? { net: { kind: "net", backend: { kind: "wisp", servers: config.wisp } } }
          : {}),
      });
      // Drain the boot console independently of PTY sessions to avoid backpressure.
      vm.output.pipeTo(new WritableStream({ write() {} })).catch(() => {});
      // The signal would stop a booted kernel, so it must not fire from here on.
      booted = true;
      clearTimeout(bootTimer);
      const notice = vm.disks?.find((disk) => disk.notice)?.notice;
      if (notice) {
        console.warn("Linux data disk is not persistent:", notice);
        diskProblem ??= `Linux changes in this tab are not saved (${notice}).`;
      }
      await prepareToolchains(vm, sdk, base);
      await vm.addCommand("syntaxis-require-network", () =>
        requireGuestNetwork(config, ensureRelayReady),
      );
      const prepareDependencies = workspaceDependencies(vm, root);
      await vm.addCommand("syntaxis-node-deps", async () => {
        if (!(await prepareDependencies(true))) {
          throw new Error("Create package.json at /workspace before preparing Linux node_modules.");
        }
        return "Linux node_modules is ready.\n";
      });
      await prepareWorkspaceDependencies(prepareDependencies);
      await checkWorkspace(revision, root);
      const context = {
        vm,
        fs,
        workspaceId,
        root,
        release,
        flush,
        prepareDependencies,
        sessions: new Map(),
        connections: new Set(),
        config,
        get relayReady() {
          return relayReady;
        },
        ensureRelayReady,
        name,
        languageEndpoints: new Map(),
        languageProcesses: 0,
        pi: new GuestPi(vm),
        get diskProblem() {
          return diskProblem;
        },
      };
      current = context;
      vm.exited.then(() => {
        relayProbe.abort();
        flush();
        release();
        if (current === context) current = undefined;
        closeGuestPreviews(context);
        for (const connection of context.connections) connection.close();
        for (const endpoint of context.languageEndpoints.values())
          globalThis.SyntaxisEditorTransports?.delete(endpoint);
      });
      return context;
    } catch (error) {
      clearTimeout(bootTimer);
      relayProbe.abort();
      if (vm) {
        vm.stop();
        await vm.exited;
      }
      release();
      if (boot.signal.aborted)
        throw new Error(
          "Linux stopped making progress while starting. Check the connection and try again.",
        );
      throw error;
    }
  });
  starting = result.catch(() => {});
  return result;
}

export async function execute(workspaceId, command) {
  if (activeCommand) throw new Error("Another browser command is running");
  const controller = new AbortController();
  activeCommand = controller;
  let timer;
  let context;
  try {
    context = await ensureKernel(workspaceId);
    if (controller.signal.aborted)
      return { stdout: "", stderr: "Command cancelled.\n", exitCode: 130 };
    timer = setTimeout(() => controller.abort(), 120_000);
    const result = await context.vm.exec("sh", ["-c", command], {
      cwd: ROOT,
      env: npmEnvironment,
      maxBuffer: MAX_OUTPUT,
      signal: controller.signal,
    });
    return {
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.exitCode ?? 128 + (result.signal ?? 0),
    };
  } catch (error) {
    if (controller.signal.aborted)
      return {
        stdout: "",
        stderr: "Command cancelled or timed out; completed file writes are retained.\n",
        exitCode: 130,
      };
    throw error;
  } finally {
    clearTimeout(timer);
    context?.flush();
    if (activeCommand === controller) activeCommand = undefined;
  }
}

export function cancel() {
  activeCommand?.abort();
}

export async function status(workspaceId) {
  const context = await ensureKernel(workspaceId);
  return { network: context.config.wisp ?? "disabled", stats: await context.vm.stats() };
}

export function createTerminalConnection(context) {
  let closed = false;
  let handshaken = false;
  const queue = [];
  let waiting;
  const attached = new Set();
  const summary = (session) => ({
    id: session.id,
    name: session.name,
    lifecycle: session.lifecycle,
    size: session.size,
    exit_code: session.exitCode ?? null,
  });
  const push = (message) => {
    if (closed) return;
    // Bound pending output for a suspended UI. Reattachment replays recent output.
    if (message.type === "output" && queue.length >= 256) {
      queue.splice(0, queue.length, {
        type: "error",
        error: {
          code: "output_lagged",
          message: "Terminal output lagged; reattach to resume",
          session_id: message.session_id,
        },
      });
    }
    queue.push(message);
    waiting?.();
    waiting = undefined;
  };
  const connection = {
    push,
    attached,
    close() {
      closed = true;
      context.connections.delete(connection);
      waiting?.();
    },
    async receive() {
      while (!queue.length) {
        if (closed) throw new Error("Terminal connection closed");
        await new Promise((resolve) => {
          waiting = resolve;
        });
      }
      return queue.shift();
    },
    async send(message) {
      if (closed) throw new Error("Terminal connection closed");
      if (message.type === "hello") {
        if (message.version !== 2) throw new Error("Unsupported terminal protocol");
        handshaken = true;
        push({ type: "hello", version: 2 });
        return;
      }
      if (!handshaken) throw new Error("Terminal handshake required");
      const session = context.sessions.get(message.session_id);
      const required = () => {
        if (!session) throw new Error("Terminal session not found");
        return session;
      };
      const publish = (value) => {
        for (const conn of context.connections) conn.push(value);
      };
      switch (message.type) {
        case "list":
          push({ type: "sessions", sessions: Array.from(context.sessions.values(), summary) });
          break;
        case "ping":
          push({ type: "pong", nonce: message.nonce });
          break;
        case "create": {
          if (context.sessions.size >= 16)
            throw new Error("At most 16 Linux terminals may be open");
          const size = message.size;
          const args = message.command ? ["-lc", message.command] : ["-l"];
          const pty = await context.vm.spawn("sh", args, {
            cwd: ROOT,
            env: npmEnvironment,
            cols: size.columns,
            rows: size.rows,
          });
          const session = {
            id: crypto.randomUUID(),
            name: message.name?.trim() || `Shell ${context.sessions.size + 1}`,
            size,
            lifecycle: "running",
            pty,
            sequence: 0,
            replay: new Uint8Array(),
          };
          context.sessions.set(session.id, session);
          // Like the server transport, creating a session attaches its caller.
          attached.clear();
          attached.add(session.id);
          push({ type: "created", session: summary(session) });
          const output = (bytes) => {
            session.sequence++;
            const combined = new Uint8Array(session.replay.length + bytes.length);
            combined.set(session.replay);
            combined.set(bytes, session.replay.length);
            session.replay = combined.slice(-65536);
            for (const conn of context.connections)
              if (conn.attached.has(session.id))
                conn.push({
                  type: "output",
                  session_id: session.id,
                  sequence: session.sequence,
                  data: Array.from(bytes),
                  replay: false,
                });
          };
          if (context.diskProblem)
            output(new TextEncoder().encode(`\x1b[33m${context.diskProblem}\x1b[0m\r\n`));
          pty.output.pipeTo(new WritableStream({ write: output })).catch(() => {});
          const finish = (end) => {
            session.lifecycle = end ? "exited" : "failed";
            session.exitCode = end?.type === "exit" ? end.code : null;
            context.flush();
            if (context.sessions.has(session.id)) {
              publish({ type: "lifecycle", session: summary(session) });
              if (context === current) {
                notify(
                  context.workspace,
                  { type: "terminal", session_id: session.id },
                  session.exitCode === 0 ? "completed" : "failed",
                  session.name,
                  session.exitCode === 0
                    ? "The terminal exited successfully."
                    : "The terminal ended with an error.",
                );
              }
            }
          };
          pty.ended.then(finish, () => finish(null));
          break;
        }
        case "attach": {
          required();
          attached.clear();
          attached.add(session.id);
          push({ type: "attached", session: summary(session) });
          if (session.replay.length)
            push({
              type: "output",
              session_id: session.id,
              sequence: session.sequence,
              data: Array.from(session.replay),
              replay: true,
            });
          break;
        }
        case "detach":
          required();
          attached.delete(session.id);
          push({ type: "detached", session_id: session.id });
          break;
        case "write":
          await required().pty.write(new Uint8Array(message.data));
          break;
        case "resize":
          await required().pty.resize(message.size.columns, message.size.rows);
          session.size = message.size;
          break;
        case "close":
          required();
          context.sessions.delete(session.id);
          await session.pty.close();
          publish({ type: "closed", session_id: session.id });
          break;
        case "close_all": {
          const sessions = Array.from(context.sessions.values());
          context.sessions.clear();
          await Promise.allSettled(sessions.map((session) => session.pty.close()));
          for (const session of sessions) {
            publish({ type: "closed", session_id: session.id });
          }
          break;
        }
        default:
          throw new Error(`Unsupported terminal operation: ${message.type}`);
      }
    },
  };
  context.connections.add(connection);
  return connection;
}

// Kept out of the SDK namespace: these functions are Syntaxis's versioned port.
const connections = new Map();
globalThis.SyntaxisBrowserKernel = {
  version: 1,
  execute,
  cancel,
  status,
  networkSettings,
  saveRelay,
  removeWorkspaceData,
  async openGuestPreview(workspaceId, port, origin) {
    if (!current || current.workspaceId !== workspaceId) {
      throw new Error("Start the web server in this workspace’s Linux terminal first.");
    }
    return openGuestPreview(current, port, origin);
  },
  closeGuestPreview,
  guestPreviewStatus(workspaceId) {
    return { running: current?.workspaceId === workspaceId && Boolean(current?.previewProcess) };
  },
  async startGuestPreview(workspaceId, command) {
    const context = await ensureKernel(workspaceId);
    await startPreviewProcess(context, command, npmEnvironment);
    return { running: Boolean(context.previewProcess) };
  },
  async stopGuestPreview(workspaceId, command) {
    if (current?.workspaceId === workspaceId) {
      await stopPreviewProcess(current, command, npmEnvironment);
    }
    return { running: false };
  },
  clearNotification,
  subscribeNotifications,
  async aiProviderAuth(workspaceId, operation, ...args) {
    const needsGuest = ["list", "start", "logout"].includes(operation);
    const context = needsGuest ? await ensureKernel(workspaceId) : current;
    if (context?.workspaceId !== workspaceId) {
      if (operation === "cancel") return null;
      throw new Error("The Linux workspace changed.");
    }
    if (operation === "start" && args[1] === "oauth") {
      await requireGuestNetwork(context.config, context.ensureRelayReady);
      if (context !== current) throw new Error("The Linux workspace changed.");
    }
    if (operation === "list") {
      const providers = await context.pi.auth.request(operation);
      if (
        !context.config.wisp ||
        (context.config.wisp.startsWith("ws:") && (await context.relayReady) === false)
      ) {
        for (const provider of providers) {
          for (const method of provider.methods) {
            if (method.kind === "oauth") {
              method.unavailable_reason =
                "Subscription sign-in needs guest networking. See Settings → Wisp relay.";
            }
          }
        }
      }
      return providers;
    }
    return context.pi.auth.request(operation, ...args);
  },
  async aiOperation(workspace, operation, ...args) {
    if (operation === "list") {
      const revision = workspaceRevision;
      const root = await activeRoot();
      const db = await openRootRegistry();
      try {
        const disk = await registeredDisk(db, root, workspace.id);
        await checkWorkspace(revision, root);
        if (!disk) return [];
      } finally {
        db.close();
      }
    }
    const context = await ensureKernel(workspace.id);
    if (context.workspaceId !== workspace.id) throw new Error("The Linux workspace changed.");
    return context.pi.operation(workspace, operation, ...args);
  },
  async aiStream(workspace, id, operation, value, listener) {
    const context = await ensureKernel(workspace.id);
    if (context.workspaceId !== workspace.id) throw new Error("The Linux workspace changed.");
    const session = await context.pi.select(workspace, id);
    return operation === "watch"
      ? context.pi.subscribe(session, listener)
      : context.pi.run(session, operation, value, listener);
  },
  async connect(workspaceId, workspace) {
    const id = crypto.randomUUID();
    const context = await ensureKernel(workspaceId);
    if (workspace && workspaceId === context.workspaceId) context.workspace = workspace;
    connections.set(id, createTerminalConnection(context));
    return id;
  },
  send: (id, message) => connections.get(id).send(message),
  receive: (id) => connections.get(id).receive(),
  disconnect(id) {
    connections.get(id)?.close();
    connections.delete(id);
  },
  async languageService(workspaceId, definition) {
    const context = await ensureKernel(workspaceId);
    const available = await context.vm.exec(
      "sh",
      ["-c", 'command -v "$1"', "sh", definition.executable],
      { cwd: ROOT },
    );
    if (available.exitCode !== 0)
      throw new Error(
        `${definition.executable} is not installed in Linux. Install it in the guest (for example with apk or npm -g), then retry.`,
      );
    globalThis.SyntaxisEditorTransports ??= new Map();
    let endpoint = context.languageEndpoints.get(definition.id);
    if (!endpoint) {
      endpoint = `syntaxis-local:${crypto.randomUUID()}`;
      context.languageEndpoints.set(definition.id, endpoint);
      globalThis.SyntaxisEditorTransports.set(endpoint, async () => {
        if (context.languageProcesses >= 4)
          throw new Error("At most four Linux language servers may run");
        context.languageProcesses++;
        try {
          return await processTransport(context.vm, definition.executable, definition.args, () => {
            context.languageProcesses--;
          });
        } catch (error) {
          context.languageProcesses--;
          throw error;
        }
      });
    }
    return { endpoint, sessionKey: `${context.name}:${definition.id}` };
  },
};
