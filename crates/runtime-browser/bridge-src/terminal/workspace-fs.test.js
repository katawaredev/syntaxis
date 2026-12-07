import { expect, test } from "bun:test";
import { createWorkspaceFs, exactBuffer, STREAM_IDLE_MS, workspaceParts } from "./workspace-fs.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// Matches WebKit's FileSystemWritableFileStream, which writes the entire backing
// ArrayBuffer of a typed array and ignores the view's byteOffset and byteLength.
async function webkitChunkBytes(data) {
  if (typeof data === "string") return encoder.encode(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer.slice(0));
  if (data instanceof Blob) return new Uint8Array(await data.arrayBuffer());
  return new Uint8Array(data.slice(0));
}

class Directory {
  kind = "directory";
  children = new Map();
  constructor(name) {
    this.name = name;
  }
  async getDirectoryHandle(name, { create = false } = {}) {
    return this.get(name, "directory", create);
  }
  async getFileHandle(name, { create = false } = {}) {
    return this.get(name, "file", create);
  }
  get(name, kind, create) {
    let value = this.children.get(name);
    if (value && value.kind !== kind) throw new DOMException("Wrong kind", "TypeMismatchError");
    if (!value && !create) throw new DOMException("Missing", "NotFoundError");
    if (!value) {
      value = kind === "directory" ? new Directory(name) : new FileHandle(name);
      this.children.set(name, value);
    }
    return value;
  }
  async removeEntry(name, { recursive = false } = {}) {
    const value = this.children.get(name);
    if (!value) throw new DOMException("Missing", "NotFoundError");
    if (value.kind === "directory" && value.children.size && !recursive)
      throw new DOMException("Not empty", "InvalidModificationError");
    this.children.delete(name);
  }
  async *values() {
    yield* this.children.values();
  }
}

class FileHandle {
  kind = "file";
  bytes = new Uint8Array();
  opened = 0;
  constructor(name) {
    this.name = name;
  }
  async getFile() {
    return new File([this.bytes], this.name, { lastModified: Date.now() });
  }
  async createWritable({ keepExistingData = false } = {}) {
    this.opened++;
    let swap = keepExistingData ? this.bytes.slice() : new Uint8Array();
    let cursor = 0;
    const put = (position, data) => {
      const end = position + data.length;
      if (end > swap.length) {
        const grown = new Uint8Array(end);
        grown.set(swap);
        swap = grown;
      }
      swap.set(data, position);
      cursor = end;
    };
    return {
      write: async (chunk) => {
        const params = chunk?.constructor === Object ? chunk : { type: "write", data: chunk };
        if (params.type !== "write") throw new Error(`Unsupported command ${params.type}`);
        put(params.position ?? cursor, await webkitChunkBytes(params.data));
      },
      truncate: async (size) => {
        const next = new Uint8Array(size);
        next.set(swap.subarray(0, size));
        swap = next;
      },
      close: async () => {
        this.bytes = swap;
      },
      abort: async () => {},
    };
  }
}

// A 9p Twrite frame: size[4] type[1] tag[2] fid[4] offset[8] count[4] data.
function twrite(payload) {
  const data = encoder.encode(payload);
  const frame = new Uint8Array(23 + data.length);
  const view = new DataView(frame.buffer);
  view.setUint32(0, frame.length, true);
  view.setUint8(4, 118);
  view.setUint32(7, 3, true);
  view.setUint32(19, data.length, true);
  frame.set(data, 23);
  return frame;
}

const contents = async (root, name) => (await (await root.getFileHandle(name)).getFile()).text();

test("guest writes store only the payload of their 9p frame", async () => {
  const root = new Directory("root");
  const fs = createWorkspaceFs(root);
  const file = await fs.create("/package.json", 0o644);
  const json = '{\n  "name": "fixture"\n}\n';
  const frame = twrite(json);
  expect(await file.write(0, frame.subarray(23))).toBe(json.length);
  await file.close();
  expect(await contents(root, "package.json")).toBe(json);
});

test("a pending write keeps the bytes the guest handed over", async () => {
  const root = new Directory("root");
  const fs = createWorkspaceFs(root);
  const file = await fs.create("/notes.txt", 0o644);
  const frame = twrite("first");
  const written = file.write(0, frame.subarray(23));
  frame.fill(0x21);
  await written;
  await file.close();
  expect(await contents(root, "notes.txt")).toBe("first");
});

test("chunked and appended guest writes preserve earlier data", async () => {
  const root = new Directory("root");
  const fs = createWorkspaceFs(root);
  const file = await fs.create("/log.txt", 0o644);
  await Promise.all([
    file.write(0, twrite("hello ").subarray(23)),
    file.write(6, twrite("world").subarray(23)),
  ]);
  await file.close();
  expect(await contents(root, "log.txt")).toBe("hello world");
  const appended = await fs.open("/log.txt", { read: true, write: true, append: true });
  await appended.write(0, twrite("!\n").subarray(23));
  await appended.close();
  expect(await contents(root, "log.txt")).toBe("hello world!\n");
  const truncated = await fs.open("/log.txt", { write: true, truncate: true });
  await truncated.write(0, twrite("new").subarray(23));
  await truncated.close();
  expect(await contents(root, "log.txt")).toBe("new");
});

test("renaming over an existing file without move() copies exact contents", async () => {
  const root = new Directory("root");
  const fs = createWorkspaceFs(root);
  const target = await fs.create("/index", 0o644);
  await target.write(0, twrite("old").subarray(23));
  await target.close();
  const lock = await fs.create("/index.lock", 0o644);
  await lock.write(0, twrite("replacement").subarray(23));
  await fs.rename("/index.lock", "/index");
  expect(await contents(root, "index")).toBe("replacement");
  await expect(fs.getattr("/index.lock")).rejects.toMatchObject({ code: "ENOENT" });
});

test("read-only descriptors reject writes", async () => {
  const root = new Directory("root");
  const fs = createWorkspaceFs(root);
  await fs.create("/readme", 0o644);
  const file = await fs.open("/readme", { read: true });
  await expect(file.write(0, encoder.encode("x"))).rejects.toMatchObject({ code: "EACCES" });
});

test("exactBuffer copies only the viewed bytes into an unshared buffer", () => {
  const frame = twrite("payload");
  const copied = exactBuffer(frame.subarray(23));
  expect(copied).toBeInstanceOf(ArrayBuffer);
  expect(decoder.decode(copied)).toBe("payload");
  const shared = new Uint8Array(new SharedArrayBuffer(8), 2, 4);
  expect(exactBuffer(shared)).toBeInstanceOf(ArrayBuffer);
  expect(exactBuffer(shared).byteLength).toBe(4);
});

test("workspace paths reject traversal and separators", () => {
  expect(workspaceParts("/src//main.js")).toEqual(["src", "main.js"]);
  for (const path of ["/../etc", "/a/./b", "/a\\b", "/a\0b"])
    expect(() => workspaceParts(path)).toThrow("Invalid workspace path");
});

test("sequential writes share one stream and stay visible to the guest", async () => {
  const root = new Directory("root");
  const fs = createWorkspaceFs(root);
  const file = await fs.create("/big.bin", 0o644);
  const handle = await root.getFileHandle("big.bin");
  for (let index = 0; index < 50; index++)
    await file.write(index * 4, encoder.encode(String(index).padStart(4, "0")));
  expect(handle.opened).toBe(1);
  expect((await file.getattr()).size).toBe(200);
  expect((await fs.getattr("/big.bin")).size).toBe(200);
  await file.write(200, encoder.encode("more"));
  expect(handle.opened).toBe(1);
  expect(decoder.decode(await file.read(196, 8))).toBe("0049more");
  await file.write(200, encoder.encode("tail"));
  expect(handle.opened).toBe(2);
  await file.fsync();
  expect((await contents(root, "big.bin")).slice(-8)).toBe("0049tail");
  expect((await fs.getattr("/big.bin")).size).toBe(204);
});

test("a pause commits an open file for other readers", async () => {
  const root = new Directory("root");
  const changes = [];
  const fs = createWorkspaceFs(root, (path, kind) => changes.push([path, kind]));
  const file = await fs.create("/server.log", 0o644);
  await file.write(0, encoder.encode("ready\n"));
  await new Promise((resolve) => setTimeout(resolve, STREAM_IDLE_MS + 50));
  expect(await contents(root, "server.log")).toBe("ready\n");
  expect(changes).toContainEqual(["/server.log", "modified"]);
});

test("other changes commit the open file first", async () => {
  const root = new Directory("root");
  const fs = createWorkspaceFs(root);
  const file = await fs.create("/out.txt", 0o644);
  await file.write(0, encoder.encode("done"));
  await fs.rename("/out.txt", "/final.txt");
  expect(await contents(root, "final.txt")).toBe("done");
});

test("a failed commit is reported by the file's next operation", async () => {
  const root = new Directory("root");
  const fs = createWorkspaceFs(root);
  const file = await fs.create("/full.bin", 0o644);
  const handle = await root.getFileHandle("full.bin");
  const createWritable = handle.createWritable.bind(handle);
  handle.createWritable = async (options) => {
    const writer = await createWritable(options);
    writer.close = async () => {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    };
    return writer;
  };
  await file.write(0, encoder.encode("data"));
  await fs.mkdir("/other", 0o755);
  await expect(file.close()).rejects.toMatchObject({ code: "ENOSPC" });
  await expect(file.close()).resolves.toBeUndefined();
});

test("truncating to zero does not copy the old contents", async () => {
  const root = new Directory("root");
  const fs = createWorkspaceFs(root);
  const file = await fs.create("/data", 0o644);
  await file.write(0, encoder.encode("old contents"));
  await file.close();
  const handle = await root.getFileHandle("data");
  let kept;
  const createWritable = handle.createWritable.bind(handle);
  handle.createWritable = (options) => {
    kept = options.keepExistingData;
    return createWritable(options);
  };
  const reopened = await fs.open("/data", { write: true, truncate: true });
  expect(kept).toBe(false);
  await reopened.close();
  expect(await contents(root, "data")).toBe("");
  await fs.setattr("/data", { size: 3 });
  expect((await fs.getattr("/data")).size).toBe(3);
});
