// A live 9p export of the editor's File System Access directory. The guest never
// receives handles outside this root. Unsupported POSIX operations fail explicitly.
const fail = (code, message) => Object.assign(new Error(message), { code });

// WebKit writes the whole backing ArrayBuffer of a typed array passed to
// FileSystemWritableFileStream.write() and ignores its byteOffset and byteLength
// (FileSystemWritableFileStreamSink::fetchDataBytesForWrite). A guest write is a
// view into its 9p frame, so Safari stored the frame header before the file
// contents. Always hand the browser an exact, privately owned ArrayBuffer; the
// copy also keeps the bytes stable while the write waits behind other mutations.
export function exactBuffer(bytes) {
  if (bytes instanceof ArrayBuffer) return bytes.slice(0);
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength).slice().buffer;
}

export function workspaceParts(path) {
  const parts = String(path).split("/").filter(Boolean);
  if (
    parts.some(
      (part) => part === "." || part === ".." || part.includes("\\") || part.includes("\0"),
    )
  )
    throw fail("EINVAL", "Invalid workspace path");
  return parts;
}

// Opening a FileSystemWritableFileStream with keepExistingData copies the file
// into a swap file, so one stream per 9p write made large writes quadratic. A
// file being written keeps one stream. It commits when the file is read,
// synced or closed, before any other change, and after this pause.
export const STREAM_IDLE_MS = 250;

export function createWorkspaceFs(root, changed = () => {}) {
  const modes = new Map();
  // Serialize mutations, including a complete read/modify/commit operation, so
  // separate guest descriptors cannot silently lose one another's writes.
  let pending = Promise.resolve();
  // The open stream: { owner, writer, path, size, timer }.
  let stream;
  // Like a kernel's writeback, a failed commit is reported by the owning
  // file's next write, fsync or close.
  const commit = async () => {
    const open = stream;
    if (!open) return;
    stream = undefined;
    clearTimeout(open.timer);
    try {
      await open.writer.close();
      changed(open.path, "modified");
    } catch (error) {
      await open.writer.abort().catch(() => {});
      open.owner.error ??= error;
    }
  };
  const mutate = (operation, { keepStream = false } = {}) => {
    const result = pending.then(async () => {
      if (!keepStream) await commit();
      return operation();
    });
    pending = result.catch(() => {});
    return result;
  };
  // Waits for queued changes. A stat during a write reports the written size
  // without committing, or writes would turn quadratic again.
  const current = async (path, handle) => {
    const open = await mutate(async () => (stream?.path === path ? stream : undefined), {
      keepStream: true,
    });
    const attributes = await attr(path, handle ?? (await at(path)));
    return open ? { ...attributes, size: open.size, mtimeMs: Date.now() } : attributes;
  };
  // Waits for queued changes, committing a stream that holds this path's data.
  const settle = (path) =>
    mutate(
      async () => {
        if (stream?.path === path) await commit();
      },
      { keepStream: true },
    );
  const wrap = async (operation) => {
    try {
      return await operation();
    } catch (error) {
      if (typeof error.code === "string") throw error;
      const code =
        {
          NotFoundError: "ENOENT",
          TypeMismatchError: "ENOTDIR",
          NotAllowedError: "EACCES",
          NoModificationAllowedError: "EBUSY",
          QuotaExceededError: "ENOSPC",
          InvalidModificationError: "ENOTEMPTY",
        }[error.name] ?? "EIO";
      throw fail(code, error.message);
    }
  };
  const directory = async (parts) => {
    let handle = root;
    for (const part of parts) handle = await handle.getDirectoryHandle(part);
    return handle;
  };
  const parent = async (path) => {
    const parts = workspaceParts(path);
    const name = parts.pop();
    if (!name) throw fail("EPERM", "The workspace root cannot be modified");
    return [await directory(parts), name];
  };
  const at = async (path) => {
    if (workspaceParts(path).length === 0) return root;
    const [dir, name] = await parent(path);
    try {
      return await dir.getFileHandle(name);
    } catch (error) {
      if (error.name !== "TypeMismatchError") throw error;
      return dir.getDirectoryHandle(name);
    }
  };
  const attr = async (path, handle) => {
    if (handle.kind === "directory") return { type: "dir", mode: modes.get(path) ?? 0o755 };
    const file = await handle.getFile();
    return {
      type: "file",
      size: file.size,
      mtimeMs: file.lastModified,
      mode: modes.get(path) ?? 0o644,
      version: 0,
    };
  };
  const fileObject = (path, handle, flags) => {
    const owner = { error: undefined };
    const reportFailure = () => {
      const { error } = owner;
      owner.error = undefined;
      if (error) throw error;
    };
    const writable = async (keepExistingData) => {
      if (stream?.owner === owner) return stream;
      await commit();
      const size = keepExistingData ? (await handle.getFile()).size : 0;
      const writer = await handle.createWritable({ keepExistingData });
      stream = { owner, writer, path, size, timer: undefined };
      return stream;
    };
    // Runs one change on this file's open stream.
    const update = (operation, keepExistingData = true) =>
      wrap(() =>
        mutate(
          async () => {
            if (!flags.write) throw fail("EACCES", "File was opened read-only");
            reportFailure();
            const open = await writable(keepExistingData);
            try {
              await operation(open);
            } catch (error) {
              // A failed write errors the stream; like a failed writeback,
              // the data not yet committed is lost.
              stream = undefined;
              clearTimeout(open.timer);
              await open.writer.abort().catch(() => {});
              throw error;
            }
            clearTimeout(open.timer);
            open.timer = setTimeout(() => {
              if (stream === open) mutate(() => {}).catch(() => {});
            }, STREAM_IDLE_MS);
          },
          { keepStream: true },
        ),
      );
    const finish = () =>
      wrap(() =>
        mutate(
          async () => {
            if (stream?.owner === owner) await commit();
            reportFailure();
          },
          { keepStream: true },
        ),
      );
    return {
      read: (offset, length) =>
        wrap(async () => {
          await settle(path);
          return new Uint8Array(
            await (await handle.getFile()).slice(offset, offset + length).arrayBuffer(),
          );
        }),
      write: async (offset, bytes) => {
        // Copy synchronously, before any await; see exactBuffer().
        const data = exactBuffer(bytes);
        await update(async (open) => {
          const position = flags.append ? open.size : offset;
          await open.writer.write({ type: "write", position, data });
          open.size = Math.max(open.size, position + data.byteLength);
        });
        return data.byteLength;
      },
      getattr: () => wrap(() => current(path, handle)),
      setattr: async (attrs) => {
        if (attrs.size !== undefined) {
          const { size } = attrs;
          // Truncating to zero needs no copy of the old contents.
          await update(async (open) => {
            if (open.size !== size) await open.writer.truncate(size);
            open.size = size;
          }, size !== 0);
        }
        if (attrs.mode !== undefined) modes.set(path, attrs.mode & 0o777);
      },
      fsync: finish,
      close: finish,
    };
  };
  const copy = async (source, destDir, name) => {
    if (source.kind === "directory") {
      const target = await destDir.getDirectoryHandle(name, { create: true });
      for await (const child of source.values()) await copy(child, target, child.name);
    } else {
      const target = await destDir.getFileHandle(name, { create: true });
      const writer = await target.createWritable();
      try {
        await writer.write(await source.getFile());
        await writer.close();
      } catch (error) {
        await writer.abort().catch(() => {});
        throw error;
      }
    }
  };
  return {
    getattr: (path) => wrap(() => current(path)),
    readdir: (path) =>
      wrap(async () => {
        await pending;
        const entries = [];
        for await (const handle of (await directory(workspaceParts(path))).values())
          entries.push({ name: handle.name, type: handle.kind === "directory" ? "dir" : "file" });
        return entries;
      }),
    open: (path, flags) =>
      wrap(async () => {
        const handle = await at(path);
        if (handle.kind !== "file") throw fail("EISDIR", "Cannot open a directory as a file");
        const file = fileObject(path, handle, flags);
        if (flags.truncate) await file.setattr({ size: 0 });
        return file;
      }),
    create: (path, mode) =>
      wrap(() =>
        mutate(async () => {
          const [dir, name] = await parent(path);
          try {
            await at(path);
            throw fail("EEXIST", "Workspace entry already exists");
          } catch (error) {
            if (error.name !== "NotFoundError") throw error;
          }
          const handle = await dir.getFileHandle(name, { create: true });
          modes.set(path, mode & 0o777);
          changed(path, "added");
          return fileObject(path, handle, { read: true, write: true });
        }),
      ),
    mkdir: (path, mode) =>
      wrap(() =>
        mutate(async () => {
          const [dir, name] = await parent(path);
          try {
            await at(path);
            throw fail("EEXIST", "Workspace entry already exists");
          } catch (error) {
            if (error.name !== "NotFoundError") throw error;
          }
          await dir.getDirectoryHandle(name, { create: true });
          modes.set(path, mode & 0o777);
          changed(path, "added");
        }),
      ),
    remove: (path, isDir) =>
      wrap(() =>
        mutate(async () => {
          const handle = await at(path);
          if ((handle.kind === "directory") !== isDir)
            throw fail(isDir ? "ENOTDIR" : "EISDIR", "Entry type changed");
          const [dir, name] = await parent(path);
          await dir.removeEntry(name);
          modes.delete(path);
          changed(path, "deleted");
        }),
      ),
    rename: (from, to) =>
      wrap(() =>
        mutate(async () => {
          if (from === to) return;
          if (to.startsWith(`${from}/`))
            throw fail("EINVAL", "Cannot move a directory into itself");
          const source = await at(from);
          const [destDir, name] = await parent(to);
          let destination;
          try {
            destination = await at(to);
          } catch (error) {
            if (error.name !== "NotFoundError") throw error;
          }
          if (destination) {
            if (source.kind !== destination.kind)
              throw fail(
                source.kind === "directory" ? "ENOTDIR" : "EISDIR",
                "Rename destination has another type",
              );
            if (destination.kind === "directory") {
              for await (const _entry of destination.values())
                throw fail("ENOTEMPTY", "Rename destination is not empty");
            }
          }
          // move() is atomic on supporting OPFS implementations. User-visible
          // directories need a copy/remove fallback; never delete the source first.
          if (typeof source.move === "function") {
            try {
              await source.move(destDir, name);
            } catch (error) {
              if (error.name !== "NotSupportedError") throw error;
              await copy(source, destDir, name);
              const [dir, old] = await parent(from);
              await dir.removeEntry(old, { recursive: source.kind === "directory" });
            }
          } else {
            await copy(source, destDir, name);
            const [dir, old] = await parent(from);
            await dir.removeEntry(old, { recursive: source.kind === "directory" });
          }
          for (const [path, mode] of Array.from(modes)) {
            if (path === from || path.startsWith(`${from}/`)) {
              modes.delete(path);
              modes.set(`${to}${path.slice(from.length)}`, mode);
            }
          }
          changed(from, "deleted");
          changed(to, "added");
        }),
      ),
    setattr: async (path, attrs) => {
      const file = await wrap(async () => fileObject(path, await at(path), { write: true }));
      await file.setattr(attrs);
      await file.close();
    },
    // Commits a pending write, such as before the page unloads.
    flush: () => mutate(() => {}),
    close: () => mutate(() => {}),
    // File System Access cannot represent these. Do not create fake links in
    // the user's directory or silently turn links into ordinary files.
    symlink: () => {
      throw fail(
        "EOPNOTSUPP",
        "Browser workspace mounts do not support symbolic links; use the guest disk",
      );
    },
    link: () => {
      throw fail(
        "EOPNOTSUPP",
        "Browser workspace mounts do not support hard links; use the guest disk",
      );
    },
  };
}
