import { expect, test } from "bun:test";
import { bytePositions, selectionBytes } from "./offsets.js";

test("search offsets account for CRLF and all UTF-8 widths, including backwards seeks", () => {
  const position = bytePositions("a\r\né界😀");
  expect([0, 1, 3, 5, 8, 12, 4, 8].map(position)).toEqual([0, 1, 2, 3, 4, 6, 2, 4]);
});

test("selection offsets encode only distinct spans through the last cursor", () => {
  const spans = [];
  const doc = {
    sliceString(from, to) {
      spans.push([from, to]);
      return "a😀\nérest".slice(from, to);
    },
  };
  const ranges = selectionBytes(doc, [
    { from: 1, to: 3 },
    { from: 5, to: 5 },
  ]);
  expect(ranges).toEqual([
    { start: 1, end: 5 },
    { start: 8, end: 8 },
  ]);
  expect(spans).toEqual([
    [0, 1],
    [1, 3],
    [3, 5],
  ]);
});
