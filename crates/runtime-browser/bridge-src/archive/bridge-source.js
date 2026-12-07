import { unzipSync, zipSync } from "fflate";

const MAX_FILES = 10_000;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_WORKSPACE_BYTES = 32 * 1024 * 1024;
const tooMany = () => new Error("The archive contains too many entries.");
const tooLarge = () => new Error("The archive exceeds the 8 MiB file or 32 MiB workspace limit.");

function checkedEntries(entries) {
  if (!Array.isArray(entries) || entries.length > MAX_FILES) throw tooMany();
  let totalBytes = 0;
  for (const entry of entries) {
    const size = entry.content?.length ?? 0;
    if (size > MAX_FILE_BYTES || (totalBytes += size) > MAX_WORKSPACE_BYTES) throw tooLarge();
  }
  return entries;
}

// Entries cross the WASM boundary as Uint8Array values, never as number arrays.
function exportZip(entries) {
  const files = Object.create(null);
  for (const entry of checkedEntries(entries)) {
    files[entry.path] =
      entry.content instanceof Uint8Array ? entry.content : new Uint8Array(entry.content);
  }
  return zipSync(files, { level: 6 });
}

function importZip(bytes) {
  let count = 0;
  let totalBytes = 0;
  // fflate inflates each entry into a buffer of its declared size. Check those
  // sizes before inflating so a small archive cannot exhaust memory.
  const files = unzipSync(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), {
    filter({ originalSize }) {
      if (++count > MAX_FILES) throw tooMany();
      if (originalSize > MAX_FILE_BYTES || (totalBytes += originalSize) > MAX_WORKSPACE_BYTES)
        throw tooLarge();
      return true;
    },
  });
  const entries = Object.entries(files).map(([path, content]) => ({
    path,
    directory: path.endsWith("/"),
    content,
  }));
  return checkedEntries(entries);
}

globalThis.SyntaxisBrowserArchive = { version: 1, exportZip, importZip };
