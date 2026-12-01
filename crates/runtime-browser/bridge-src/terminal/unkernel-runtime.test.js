import { expect, test } from "bun:test";
import { createTerminalConnection } from "./unkernel-runtime.js";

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
