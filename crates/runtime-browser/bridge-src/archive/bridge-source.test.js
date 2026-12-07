import { expect, test } from "bun:test";
import { zipSync } from "fflate";
import "./bridge-source.js";

const archive = globalThis.SyntaxisBrowserArchive;
const encoder = new TextEncoder();

test("ZIP entries round-trip as Uint8Array content", () => {
  const zip = archive.exportZip([
    { path: "src/", directory: true, content: new Uint8Array() },
    { path: "src/main.js", directory: false, content: encoder.encode("console.log(1);\n") },
  ]);
  expect(zip).toBeInstanceOf(Uint8Array);
  const entries = archive.importZip(zip);
  const main = entries.find((entry) => entry.path === "src/main.js");
  expect(main.content).toBeInstanceOf(Uint8Array);
  expect(new TextDecoder().decode(main.content)).toBe("console.log(1);\n");
  expect(entries.find((entry) => entry.path === "src/").directory).toBe(true);
});

test("highly compressed oversized entries are rejected before inflating", () => {
  const bomb = zipSync({ "zeros.bin": new Uint8Array(9 * 1024 * 1024) }, { level: 9 });
  expect(bomb.length).toBeLessThan(64 * 1024);
  expect(() => archive.importZip(bomb)).toThrow("8 MiB file or 32 MiB workspace limit");
  const files = Object.fromEntries(
    Array.from({ length: 5 }, (_, index) => [`part-${index}.bin`, new Uint8Array(7 * 1024 * 1024)]),
  );
  expect(() => archive.importZip(zipSync(files, { level: 9 }))).toThrow("32 MiB workspace limit");
});

test("archives with too many entries are rejected", () => {
  const files = Object.fromEntries(
    Array.from({ length: 10_001 }, (_, index) => [`f${index}`, new Uint8Array()]),
  );
  expect(() => archive.importZip(zipSync(files, { level: 0 }))).toThrow("too many entries");
});
