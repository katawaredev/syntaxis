import { afterEach, expect, test } from "bun:test";
import { MAX_TOOLCHAIN_BYTES, downloadLimits, downloadToolchain } from "./toolchains.mjs";

const originalFetch = globalThis.fetch;
const limits = { ...downloadLimits };
afterEach(() => {
  globalThis.fetch = originalFetch;
  Object.assign(downloadLimits, limits);
});

function serve(chunks, headers = {}, stall = false) {
  globalThis.fetch = async (_url, { signal }) =>
    new Response(
      new ReadableStream({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          if (!stall) controller.close();
          signal.addEventListener("abort", () => controller.error(signal.reason));
        },
      }),
      { headers },
    );
}

test("toolchain downloads assemble chunks with or without a declared length", async () => {
  const chunks = [new Uint8Array(700_000).fill(1), new Uint8Array(700_000).fill(2)];
  serve(chunks);
  const grown = await downloadToolchain("/assets", "git.zip", "Git", new AbortController().signal);
  expect(grown.length).toBe(1_400_000);
  expect(grown[699_999]).toBe(1);
  expect(grown[700_000]).toBe(2);
  serve(chunks, { "content-length": "1400000" });
  const exact = await downloadToolchain("/assets", "git.zip", "Git", new AbortController().signal);
  expect(exact).toEqual(grown);
});

test("toolchain downloads reject oversized archives and stalled transfers", async () => {
  serve([], { "content-length": String(MAX_TOOLCHAIN_BYTES + 1) });
  await expect(
    downloadToolchain("/assets", "node.zip", "Node.js", new AbortController().signal),
  ).rejects.toThrow("too large");
  downloadLimits.stallMs = 30;
  serve([new Uint8Array(10)], {}, true);
  await expect(
    downloadToolchain("/assets", "node.zip", "Node.js", new AbortController().signal),
  ).rejects.toThrow("The Node.js download stopped");
});
