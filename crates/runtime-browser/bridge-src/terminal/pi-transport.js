import { piPrefix } from "./toolchains.mjs";

const MAX_FRAME = 16 * 1024 * 1024;
const encoder = new TextEncoder();

export async function readJsonLines(stream, receive) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  for await (const chunk of stream) {
    const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n");
    pending = lines.pop();
    if (pending.length > MAX_FRAME) throw new Error("Pi RPC frame is too large");
    for (const line of lines) {
      if (line.length > MAX_FRAME) throw new Error("Pi RPC frame is too large");
      if (line.trim()) receive(JSON.parse(line));
    }
  }
  if (pending || decoder.decode()) throw new Error("Incomplete Pi RPC frame");
}

export async function startPi(vm, args, onEvent, onClose) {
  const child = await vm.spawn(`${piPrefix}/bin/pi`, ["--mode", "rpc", ...args], {
    pty: false,
    cwd: "/workspace",
  });
  const writer = child.stdin.getWriter();
  const pending = new Map();
  let sequence = 0;
  let closed = false;
  let writes = Promise.resolve();
  let stderr = "";
  const decoder = new TextDecoder();

  const close = (error) => {
    if (closed) return;
    closed = true;
    const reason = error ?? new Error(stderr.trim() || "Pi RPC process exited.");
    for (const request of pending.values()) request.reject(reason);
    pending.clear();
    onClose(reason);
    child.close().catch(() => {});
  };

  child.stderr
    .pipeTo(
      new WritableStream({
        write(chunk) {
          stderr = (stderr + decoder.decode(chunk, { stream: true })).slice(-2048);
        },
      }),
    )
    .catch(close);
  readJsonLines(child.stdout, (record) => {
    if (record.type !== "response") {
      onEvent(record);
      return;
    }
    const request = pending.get(record.id);
    if (!request) return;
    if (record.success) request.resolve(record.data);
    else request.reject(new Error(record.error || "Pi rejected the RPC command."));
  }).then(() => close(), close);
  child.ended.catch(close);

  const write = (record) => {
    if (closed) throw new Error("Pi RPC process is closed.");
    const bytes = encoder.encode(JSON.stringify(record) + "\n");
    if (bytes.length > MAX_FRAME) throw new Error("Pi RPC command exceeds 16 MiB.");
    const sent = writes.then(() => writer.write(bytes));
    writes = sent.catch(close);
    return sent;
  };

  return {
    close,
    write,
    async call(type, fields, timeout = 30_000) {
      const id = String(++sequence);
      const request = Promise.withResolvers();
      pending.set(id, request);
      const timer = setTimeout(
        () => request.reject(new Error(`Pi did not answer ${type}.`)),
        timeout,
      );
      try {
        await Promise.all([write({ ...fields, id, type }), request.promise]);
        return await request.promise;
      } finally {
        clearTimeout(timer);
        pending.delete(id);
      }
    },
  };
}
