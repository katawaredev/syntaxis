import { expect, test } from "bun:test";
import { lspFrames } from "./language-transport.js";

test("LSP stdio frames preserve split Unicode messages and coalesced responses", () => {
  const messages = [JSON.stringify({ text: "世界🙂" }), JSON.stringify({ id: 2, result: null })];
  const encoder = new TextEncoder();
  const wire = encoder.encode(
    messages
      .map((message) => `Content-Length: ${encoder.encode(message).length}\r\n\r\n${message}`)
      .join(""),
  );
  const received = [];
  const parse = lspFrames((message) => received.push(message));
  for (let i = 0; i < wire.length; i += 3) parse(wire.subarray(i, i + 3));
  expect(received).toEqual(messages);
});

test("malformed and oversized LSP frames fail before delivery", () => {
  const parse = lspFrames(() => {
    throw new Error("Unexpected message");
  });
  expect(() => parse(new TextEncoder().encode("Content-Length: 8388609\r\n\r\n"))).toThrow(
    "Invalid LSP Content-Length",
  );
  expect(() => lspFrames(() => {})(new Uint8Array(8193))).toThrow("LSP header");
});
