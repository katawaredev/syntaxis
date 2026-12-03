import { expect, test } from "bun:test";
import { createTerminalConnection, relayUrl } from "./unkernel-runtime.js";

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

test("creating a terminal delivers its prompt to the creating connection", async () => {
  const prompt = new TextEncoder().encode("/workspace $ ");
  const context = {
    sessions: new Map(),
    connections: new Set(),
    vm: {
      async spawn() {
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
  await connection.send({ type: "create", size: { columns: 80, rows: 24 } });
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
