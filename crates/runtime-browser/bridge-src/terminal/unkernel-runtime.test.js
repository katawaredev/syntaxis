import { expect, test } from "bun:test";
import { startPreviewProcess, stopPreviewProcess } from "./guest-preview.js";
import {
  createTerminalConnection,
  deploymentRelayUrl,
  developmentRelayUrl,
  relayUrl,
  waitForRelayHealth,
} from "./unkernel-runtime.js";

test("Preview starts one guest process and closes it before running cleanup", async () => {
  const calls = [];
  const exit = Promise.withResolvers();
  const context = {
    flush() {},
    vm: {
      async spawn(file, args, options) {
        calls.push([file, ...args, options.cwd]);
        return {
          stdout: new ReadableStream({ start: (controller) => controller.close() }),
          stderr: new ReadableStream({ start: (controller) => controller.close() }),
          ended: exit.promise,
          async close() {
            calls.push(["close"]);
            exit.resolve();
          },
        };
      },
      async exec(file, args, options) {
        calls.push([file, ...args, options.cwd]);
        return { exitCode: 0, stderr: "" };
      },
    },
  };

  await Promise.all([
    startPreviewProcess(context, "npm run dev", {}),
    startPreviewProcess(context, "npm run dev", {}),
  ]);
  expect(context.previewProcess).toBeDefined();
  await Promise.all([
    stopPreviewProcess(context, "npm run clean", {}),
    stopPreviewProcess(context, "npm run clean", {}),
  ]);
  expect(context.previewProcess).toBeUndefined();
  expect(calls).toEqual([
    ["sh", "-lc", "npm run dev", "/workspace"],
    ["close"],
    ["sh", "-lc", "npm run clean", "/workspace"],
  ]);
});

test("accepts one secure relay or an empty setting", () => {
  expect(relayUrl("  wss://relay.example/wisp/  ")).toBe("wss://relay.example/wisp/");
  expect(relayUrl(" ")).toBe("");
  for (const bad of [
    "ws://relay.example/",
    "https://relay.example/",
    "wss://user:pass@relay.example/",
    "wss://relay.example/#",
    "wss://relay.example/,wss://other.example/",
  ]) {
    expect(() => relayUrl(bad)).toThrow("Enter one wss:// relay URL");
  }
});

test("uses the Wisp upgrade path for a bare deployment URL", () => {
  expect(deploymentRelayUrl("wss://relay.example/")).toBe("wss://relay.example/wisp/");
  expect(deploymentRelayUrl("wss://relay.example/custom")).toBe("wss://relay.example/custom");
  expect(deploymentRelayUrl("")).toBe("");
  expect(relayUrl("wss://relay.example/")).toBe("wss://relay.example/");
});

test("the development relay is only available from a loopback HTTP page", () => {
  for (const host of ["127.0.0.1", "localhost", "[::1]"]) {
    expect(developmentRelayUrl("39107", new URL(`http://${host}:8080`))).toBe(
      "ws://127.0.0.1:39107/wisp/",
    );
  }
  for (const page of ["https://localhost:8080", "http://dev.example:8080"]) {
    expect(developmentRelayUrl("39107", new URL(page))).toBe("");
  }
  for (const port of ["", "0", "65536", "8080@elsewhere.example"]) {
    expect(developmentRelayUrl(port, new URL("http://localhost:8080"))).toBe("");
  }
});

test("a startup command runs directly and its output reaches the creating connection", async () => {
  const prompt = new TextEncoder().encode("/workspace $ ");
  const context = {
    sessions: new Map(),
    connections: new Set(),
    vm: {
      async spawn(command, args) {
        expect(command).toBe("sh");
        expect(args).toEqual(["-lc", "printf hello"]);
        return {
          output: new ReadableStream({
            start(controller) {
              controller.enqueue(prompt);
              controller.close();
            },
          }),
          ended: new Promise(() => {}),
        };
      },
    },
  };
  const connection = createTerminalConnection(context);
  const observer = createTerminalConnection(context);
  for (const client of [connection, observer]) {
    await client.send({ type: "hello", version: 2 });
    await client.receive();
  }
  await connection.send({
    type: "create",
    command: "printf hello",
    size: { columns: 80, rows: 24 },
  });
  const created = await connection.receive();
  expect(created.type).toBe("created");
  expect(await connection.receive()).toMatchObject({
    type: "output",
    session_id: created.session.id,
    data: Array.from(prompt),
  });
  await observer.send({ type: "list" });
  expect(await observer.receive()).toEqual({ type: "sessions", sessions: [created.session] });
  await observer.send({ type: "attach", session_id: created.session.id });
  expect((await observer.receive()).type).toBe("attached");
  expect(await observer.receive()).toMatchObject({ type: "output", replay: true });
  connection.close();
  observer.close();
});

test("closing a terminal cannot resurrect its tab when the process exits later", async () => {
  let finish;
  const context = {
    sessions: new Map(),
    connections: new Set(),
    flush() {},
    vm: {
      async spawn() {
        return {
          output: new ReadableStream({
            start(controller) {
              controller.close();
            },
          }),
          ended: new Promise((resolve) => {
            finish = resolve;
          }),
          async close() {},
        };
      },
    },
  };
  const connection = createTerminalConnection(context);
  await connection.send({ type: "hello", version: 2 });
  await connection.receive();
  await connection.send({ type: "create", size: { columns: 80, rows: 24 } });
  const { session } = await connection.receive();
  await connection.send({ type: "close", session_id: session.id });
  expect((await connection.receive()).type).toBe("closed");
  finish({ type: "exit", code: 0 });
  await Promise.resolve();
  await connection.send({ type: "list" });
  expect(await connection.receive()).toEqual({ type: "sessions", sessions: [] });
  connection.close();
});

test("a relay health probe stops when its guest fails to start", async () => {
  const original = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async (_url, { signal }) => {
    requests++;
    await new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  };
  try {
    const stop = new AbortController();
    const probe = waitForRelayHealth(new URL("https://relay.example/health"), false, stop.signal);
    await new Promise((resolve) => setTimeout(resolve, 20));
    stop.abort();
    expect(await probe).toBe(false);
    expect(requests).toBe(1);
  } finally {
    globalThis.fetch = original;
  }
});
