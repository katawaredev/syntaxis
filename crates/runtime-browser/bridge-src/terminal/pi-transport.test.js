import { expect, test } from "bun:test";
import { MAX_FRAME, readJsonLines } from "./pi-transport.js";

const encoder = new TextEncoder();

function stream(...chunks) {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

test("Pi RPC records split across chunks and coalesced in one chunk are read in order", async () => {
  const records = [];
  await readJsonLines(stream('{"a":', '1}\n{"b":"é', '"}\n\n{"c":3}\n{"d"', ":4}\n"), (record) =>
    records.push(record),
  );
  expect(records).toEqual([{ a: 1 }, { b: "é" }, { c: 3 }, { d: 4 }]);
});

test("Pi RPC records fail when incomplete or larger than the limit", async () => {
  await expect(readJsonLines(stream('{"a":1}\n{"b":'), () => {})).rejects.toThrow(
    "Incomplete Pi RPC frame",
  );
  const large = `"${"x".repeat(MAX_FRAME)}"`;
  await expect(
    readJsonLines(stream(large.slice(0, MAX_FRAME / 2), large.slice(MAX_FRAME / 2)), () => {}),
  ).rejects.toThrow("Pi RPC frame is too large");
});
