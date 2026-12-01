const MAX_MESSAGE = 8 * 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

// Linux stdio uses Content-Length framing; CodeMirror exchanges JSON strings.
export function lspFrames(onMessage) {
  let pending = new Uint8Array();
  let length;
  return (bytes) => {
    const combined = new Uint8Array(pending.length + bytes.length);
    combined.set(pending);
    combined.set(bytes, pending.length);
    pending = combined;
    while (pending.length) {
      if (length === undefined) {
        let end = -1;
        for (let i = 0; i + 3 < pending.length; i++)
          if (
            pending[i] === 13 &&
            pending[i + 1] === 10 &&
            pending[i + 2] === 13 &&
            pending[i + 3] === 10
          ) {
            end = i;
            break;
          }
        if (end < 0) {
          if (pending.length > 8192) throw new Error("LSP header exceeds 8 KiB");
          return;
        }
        if (end > 8192) throw new Error("LSP header exceeds 8 KiB");
        const match = /^Content-Length:\s*(\d+)\s*$/im.exec(
          decoder.decode(pending.subarray(0, end)),
        );
        if (!match || Number(match[1]) > MAX_MESSAGE) throw new Error("Invalid LSP Content-Length");
        length = Number(match[1]);
        pending = pending.slice(end + 4);
      }
      if (pending.length < length) return;
      const message = decoder.decode(pending.subarray(0, length));
      pending = pending.slice(length);
      length = undefined;
      onMessage(message);
    }
  };
}

export async function processTransport(vm, executable, args, ended = () => {}) {
  const process = await vm.spawn(executable, args, { pty: false, cwd: "/workspace" });
  const socket = new EventTarget();
  const handlers = new Set();
  const writer = process.stdin.getWriter();
  let closed = false;
  let writes = Promise.resolve();
  const close = () => {
    if (closed) return;
    closed = true;
    process.close().catch(() => {});
    ended();
    socket.dispatchEvent(new Event("close"));
  };
  socket.close = close;
  const parse = lspFrames((message) => {
    for (const handler of handlers) handler(message);
  });
  process.stderr.pipeTo(new WritableStream({ write() {} })).catch(close);
  process.stdout.pipeTo(new WritableStream({ write: parse })).catch(close);
  process.ended.then(close, close);
  return {
    timeout: 30_000,
    socket,
    handlers,
    transport: {
      send(message) {
        if (closed) throw new Error("The language-service connection is closed");
        const body = encoder.encode(message);
        if (body.length > MAX_MESSAGE) throw new Error("LSP message exceeds 8 MiB");
        const header = encoder.encode(`Content-Length: ${body.length}\r\n\r\n`);
        const frame = new Uint8Array(header.length + body.length);
        frame.set(header);
        frame.set(body, header.length);
        writes = writes.then(() => writer.write(frame)).catch(close);
      },
      subscribe(handler) {
        handlers.add(handler);
      },
      unsubscribe(handler) {
        handlers.delete(handler);
      },
    },
  };
}
