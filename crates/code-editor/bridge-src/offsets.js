// Rust search ranges use UTF-8 bytes; CodeMirror positions use UTF-16 and
// count CRLF as one line break. Reuse the cursor for ordered search results.
export function bytePositions(value) {
  let bytes = 0;
  let index = 0;
  let position = 0;
  return (target) => {
    if (target < bytes) {
      bytes = 0;
      index = 0;
      position = 0;
    }
    while (index < value.length && bytes < target) {
      const point = value.codePointAt(index);
      const width = point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
      if (bytes + width > target) break;
      const units = point > 0xffff ? 2 : 1;
      if (point !== 10 || value.charCodeAt(index - 1) !== 13) position += units;
      bytes += width;
      index += units;
    }
    return position;
  };
}

const encoder = new TextEncoder();

// CodeMirror selection ranges are ordered and disjoint. Encode each span at
// most once, without materializing the document after the last selection.
export function selectionBytes(doc, ranges) {
  let position = 0;
  let bytes = 0;
  const advance = (target) => {
    if (target !== position) {
      bytes += encoder.encode(doc.sliceString(position, target)).length;
      position = target;
    }
    return bytes;
  };
  return ranges.map(({ from, to }) => ({ start: advance(from), end: advance(to) }));
}
