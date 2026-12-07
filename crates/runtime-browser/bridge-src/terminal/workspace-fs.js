// A live 9p export of the editor's File System Access directory. The guest never
// receives handles outside this root. Unsupported POSIX operations fail explicitly.
const fail = (code, message) => Object.assign(new Error(message), { code });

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

export function createWorkspaceFs(root, changed = () => {}) {
  const modes = new Map();
  // Serialize mutations, including a complete read/modify/commit operation, so
  // separate guest descriptors cannot silently lose one another's writes.
  let pending = Promise.resolve();
  const mutate = (operation) => {
    const result = pending.then(operation);
    pending = result.catch(() => {});
    return result;
  };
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
    const update = (operation) =>
      wrap(() =>
        mutate(async () => {
          if (!flags.write) throw fail("EACCES", "File was opened read-only");
          const writer = await handle.createWritable({ keepExistingData: true });
          try {
            await operation(writer);
            await writer.close();
          } catch (error) {
            await writer.abort().catch(() => {});
            throw error;
          }
          changed(path, "modified");
        }),
      );
    return {
      read: (offset, length) =>
        wrap(async () => {
          await pending;
          return new Uint8Array(
            await (await handle.getFile()).slice(offset, offset + length).arrayBuffer(),
          );
        }),
      write: async (offset, bytes) => {
        // The guest may reuse or grow its WASM memory while this write waits
        // behind another mutation or for createWritable(). Keep our own copy
        // before crossing either async boundary.
        // Reported on iOS Safari; treat this as a timing-sensitive buffer
        // lifetime bug in our bridge, not expected Safari filesystem behavior.
        const data = new Uint8Array(bytes);
        await update(async (writer) => {
          const position = flags.append ? (await handle.getFile()).size : offset;
          await writer.write({ type: "write", position, data });
        });
        return data.length;
      },
      getattr: () => wrap(() => attr(path, handle)),
      setattr: async (attrs) => {
        if (attrs.size !== undefined) await update((writer) => writer.truncate(attrs.size));
        if (attrs.mode !== undefined) modes.set(path, attrs.mode & 0o777);
      },
      fsync: () => pending,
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
    getattr: (path) =>
      wrap(async () => {
        await pending;
        return attr(path, await at(path));
      }),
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
    },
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
