import { piPrefix } from "./toolchains.mjs";

// Matches the server's limit. Whole sessions, including tool output and
// images, arrive in one record.
export const MAX_FRAME = 32 * 1024 * 1024;
const encoder = new TextEncoder();

export async function readJsonLines(stream, receive) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  // Pieces of the unfinished line, joined once its newline arrives.
  let pieces = [];
  let length = 0;
  const append = (text) => {
    length += text.length;
    if (length > MAX_FRAME) throw new Error("Pi RPC frame is too large");
    if (text) pieces.push(text);
  };
  const take = (text) => {
    let start = 0;
    for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", start)) {
      append(text.slice(start, end));
      const line = pieces.join("");
      pieces = [];
      length = 0;
      if (line.trim()) receive(JSON.parse(line));
      start = end + 1;
    }
    append(text.slice(start));
  };
  for await (const chunk of stream) take(decoder.decode(chunk, { stream: true }));
  take(decoder.decode());
  if (length) throw new Error("Incomplete Pi RPC frame");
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
