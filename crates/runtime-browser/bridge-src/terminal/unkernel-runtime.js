import { createWorkspaceFs } from "./workspace-fs.js";
import { processTransport } from "./language-transport.js";
import { prepareToolchains } from "./toolchains.mjs";

const ROOT = "/workspace";
const MAX_OUTPUT = 2 * 1024 * 1024;
const RELAY_KEY = "syntaxis.browser.terminal.wisp";
let current;
let starting = Promise.resolve();
let activeCommand;

async function closeCurrent() {
  if (!current) return;
  const previous = current;
  await previous.vm.sync();
  previous.vm.stop();
  await previous.vm.exited;
  previous.release();
  if (current === previous) current = undefined;
}

globalThis.addEventListener?.("syntaxis-workspace-root-changed", () => {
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

const request = (value) =>
  new Promise((resolve, reject) => {
    value.onsuccess = () => resolve(value.result);
    value.onerror = () => reject(value.error);
  });

async function diskName(root) {
  return navigator.locks.request("syntaxis-unkernel:root-registry", () => findDiskName(root));
}

async function findDiskName(root) {
  const opening = indexedDB.open("syntaxis-unkernel", 1);
  opening.onupgradeneeded = () => opening.result.createObjectStore("roots", { keyPath: "id" });
  const db = await request(opening);
  try {
    const entries = await request(db.transaction("roots").objectStore("roots").getAll());
    for (const entry of entries) if (await root.isSameEntry(entry.handle)) return entry.id;
    const id = `syntaxis-${crypto.randomUUID()}`;
    const tx = db.transaction("roots", "readwrite");
    const committed = new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error ?? new Error("Could not remember guest disk"));
      tx.onerror = () => reject(tx.error);
    });
    tx.objectStore("roots").put({ id, handle: root });
    await committed;
    return id;
  } finally {
    db.close();
  }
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
  const stored = globalThis.localStorage.getItem(RELAY_KEY);
  const savedRelay = stored === null ? null : relayUrl(stored);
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
  const wisp = savedRelay ?? (value.wisp === undefined ? "" : relayUrl(value.wisp));
  if (
    value.memoryMiB !== undefined &&
    (!Number.isInteger(value.memoryMiB) || value.memoryMiB < 128 || value.memoryMiB > 2048)
  )
    throw new Error("unkernel memoryMiB must be an integer between 128 and 2048");
  return { memoryMiB: value.memoryMiB, wisp: wisp || undefined };
}

function demoRelay() {
  const value = globalThis.document.querySelector('meta[name="syntaxis-demo-wisp"]')?.content ?? "";
  return relayUrl(value);
}

async function networkSettings() {
  const root =
    globalThis.__SYNTAXIS_BROWSER_WORKSPACE_ROOT__ ?? (await navigator.storage.getDirectory());
  const config = await settings(root);
  return { relay: config.wisp ?? "", demo: demoRelay() || null };
}

function saveRelay(value) {
  const relay = relayUrl(value);
  globalThis.localStorage.setItem(RELAY_KEY, relay);
  return relay;
}

export async function ensureKernel(workspaceId) {
  // Boot/switch once even when the UI and agent ask for the kernel together.
  const result = starting.then(async () => {
    const root =
      globalThis.__SYNTAXIS_BROWSER_WORKSPACE_ROOT__ ?? (await navigator.storage.getDirectory());
    if (current && (await root.isSameEntry(current.root))) return current;
    await closeCurrent();
    const configured = await settings(root);
    const demo = demoRelay();
    const config = { ...configured, wisp: configured.wisp || demo || undefined };
    const base = globalThis.SyntaxisUnkernelAssets;
    if (!base) throw new Error("Unkernel assets are unavailable");
    const sdk = await import(/* @vite-ignore */ `${base}/web.mjs`);
    const support = await sdk.checkSupport();
    if (!support.ok)
      throw new Error(`This browser cannot run unkernel: ${support.problems.join("; ")}`);
    if (!globalThis.crossOriginIsolated)
      throw new Error("Unkernel requires cross-origin isolation (COOP/COEP headers)");
    if (config.wisp && config.wisp === demo) {
      // Wake the Free Render service before asking it to upgrade a WebSocket.
      const health = new URL("/health", config.wisp);
      health.protocol = "https:";
      await fetch(health, {
        mode: "no-cors",
        cache: "no-store",
        signal: AbortSignal.timeout(65_000),
      }).catch(() => {});
    }
    const name = await diskName(root);
    let release;
    let locked;
    const acquired = new Promise((resolve, reject) => {
      locked = { resolve, reject };
    });
    // The SDK's disk adapter expects the caller to hold its one-tab lock.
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
    let vm;
    try {
      vm = await sdk.createKernel({
        log: (message) => console.debug(message),
        worker: true,
        memoryMiB: config.memoryMiB ?? 512,
        memoryFallbackMiB: [256, 128],
        distro: `${base}/alpine.erofs`,
        disks: [{ kind: "data", template: "bundled", backend: "idb", name, version: "v1" }],
        mounts: { [ROOT]: fs },
        ...(config.wisp
          ? { net: { kind: "net", backend: { kind: "wisp", servers: config.wisp } } }
          : {}),
      });
      // Drain the boot console independently of PTY sessions to avoid backpressure.
      vm.output.pipeTo(new WritableStream({ write() {} })).catch(() => {});
      await prepareToolchains(vm, sdk, base);
      const context = {
        vm,
        root,
        release,
        flush,
        sessions: new Map(),
        connections: new Set(),
        config,
        name,
        languageEndpoints: new Map(),
        languageProcesses: 0,
      };
      current = context;
      vm.exited.then(() => {
        flush();
        release();
        if (current === context) current = undefined;
        for (const connection of context.connections) connection.close();
        for (const endpoint of context.languageEndpoints.values())
          globalThis.SyntaxisEditorTransports?.delete(endpoint);
      });
      return context;
    } catch (error) {
      if (vm) {
        vm.stop();
        await vm.exited;
      }
      release();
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
          const pty = await context.vm.spawn("sh", ["-l"], {
            cwd: ROOT,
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
          pty.output
            .pipeTo(
              new WritableStream({
                write(bytes) {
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
                },
              }),
            )
            .catch(() => {});
          const finish = (end) => {
            session.lifecycle = end ? "exited" : "failed";
            session.exitCode = end?.type === "exit" ? end.code : null;
            context.flush();
            if (context.sessions.has(session.id))
              publish({ type: "lifecycle", session: summary(session) });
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
  async connect(workspaceId) {
    const id = crypto.randomUUID();
    connections.set(id, createTerminalConnection(await ensureKernel(workspaceId)));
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
