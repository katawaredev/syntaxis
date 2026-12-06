const leases = new Map();
const startupTimeoutMs = 30_000;
const connectionTimeoutMs = 3_000;
const loopbackNames = ["localhost", "127.0.0.1", "[::1]", "syntaxis-preview.localhost"];
const guestHeaders = [
  "accept-ranges",
  "content-language",
  "content-range",
  "content-type",
  "etag",
  "last-modified",
  "location",
];

function stripAnsiSequences(value) {
  let output = "";
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) !== 0x1b || value[index + 1] !== "[") {
      output += value[index];
      continue;
    }
    index += 2;
    while (index < value.length) {
      const code = value.charCodeAt(index);
      if (code >= 0x40 && code <= 0x7e) break;
      index += 1;
    }
  }
  return output;
}

export async function startPreviewProcess(context, command, env) {
  if (!command.trim()) throw new Error("Enter a start command for this preview.");
  if (context.stoppingPreview) throw new Error("The preview command is stopping.");
  if (context.previewProcess) {
    await context.previewProcess.started;
    return;
  }

  const run = {
    started: context.vm.spawn("sh", ["-lc", command], { cwd: "/workspace", env, pty: false }),
    startup: new AbortController(),
    output: "",
  };
  context.previewProcess = run;
  context.lastPreviewRun = run;
  const clear = () => {
    if (context.previewProcess === run) context.previewProcess = undefined;
    context.flush();
  };
  try {
    const child = await run.started;
    run.startedAt = performance.now();
    for (const stream of [child.stdout, child.stderr]) {
      const decoder = new TextDecoder();
      const append = (text) => {
        run.output = (run.output + text).slice(-2048);
      };
      stream
        .pipeTo(
          new WritableStream({
            write: (bytes) => append(decoder.decode(bytes, { stream: true })),
            close: () => append(decoder.decode()),
          }),
        )
        .catch(() => {});
    }
    child.ended.then(clear, clear);
  } catch (error) {
    clear();
    throw error;
  }
}

export async function stopPreviewProcess(context, command, env) {
  if (context.stoppingPreview) return context.stoppingPreview;
  const run = context.previewProcess;
  run?.startup.abort();
  const stop = async () => {
    if (run) {
      const child = await run.started;
      await child.close(); // The SDK sends SIGHUP to this child's process group.
      if (context.previewProcess === run) context.previewProcess = undefined;
    }
    if (!command.trim()) return;
    const result = await context.vm.exec("sh", ["-lc", command], {
      cwd: "/workspace",
      env,
      maxBuffer: 64 * 1024,
      signal: AbortSignal.timeout(30_000),
    });
    if (result.exitCode !== 0) {
      throw new Error(result.stderr.trim() || "The preview stop command failed.");
    }
  };
  context.stoppingPreview = stop();
  try {
    await context.stoppingPreview;
  } finally {
    context.stoppingPreview = undefined;
    if (run && context.previewProcess === run) {
      run.startup = new AbortController();
    } else {
      context.lastPreviewRun = undefined;
    }
    context.flush();
  }
}

export async function openGuestPreview(context, port, previewOrigin) {
  const origin = URL.parse(previewOrigin);
  const loopback = origin && loopbackNames.includes(origin.hostname);
  if (
    !origin ||
    origin.origin === location.origin ||
    origin.origin !== previewOrigin ||
    (!loopback && origin.hostname === location.hostname) ||
    !(origin.protocol === "https:" || (origin.protocol === "http:" && loopback))
  ) {
    throw new Error("Configure a separate HTTPS preview origin (or a distinct localhost origin).");
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Enter a Linux server port from 1 to 65535.");
  }
  const active = context.previewProcess;
  const run = active ?? context.lastPreviewRun;
  const startupSignal = active?.startup.signal;
  const startupRemaining =
    active && !active.ready && active.startedAt !== undefined
      ? Math.max(0, active.startedAt + startupTimeoutMs - performance.now())
      : 0;
  const deadline = AbortSignal.timeout(Math.ceil(startupRemaining || connectionTimeoutMs));
  const signal = startupSignal ? AbortSignal.any([deadline, startupSignal]) : deadline;
  for (;;) {
    try {
      const socket = await context.vm.connect(port, { signal });
      socket.close();
      break;
    } catch (error) {
      if (startupSignal?.aborted) throw new Error("Preview startup was stopped.");
      if (!signal.aborted && error.code !== "ECONNREFUSED") throw error;
      if (signal.aborted || !startupRemaining || context.previewProcess !== active) {
        const hint = `Preview could not reach 127.0.0.1:${port} in the Linux guest. Bind the HTTP server to 127.0.0.1 and use the port it reports.`;
        const output = run && stripAnsiSequences(run.output).trim();
        throw new Error(output ? `${hint}\n\nRecent start command output:\n${output}` : hint);
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  if (startupSignal?.aborted) throw new Error("Preview startup was stopped.");
  if (active) active.ready = true;
  const id = crypto.randomUUID();
  leases.set(id, { context, port, origin: origin.origin, abort: new AbortController() });
  return { id, url: `${origin.origin}/__syntaxis_preview__.html#${id}` };
}

export function closeGuestPreview(id) {
  const lease = leases.get(id);
  if (!lease) return;
  leases.delete(id);
  lease.abort.abort();
  lease.channel?.postMessage({ closed: true });
  lease.channel?.close();
}

export function closeGuestPreviews(context) {
  for (const [id, lease] of leases) if (lease.context === context) closeGuestPreview(id);
}

globalThis.addEventListener?.("message", (event) => {
  const { type, id } = event.data ?? {};
  if (type !== "syntaxis-preview-ready" || typeof id !== "string") return;
  const lease = leases.get(id);
  if (!lease || lease.channel || lease.origin !== event.origin) return;
  const iframe = document.querySelector(`iframe[data-guest-preview="${id}"]`);
  if (iframe?.contentWindow !== event.source) return;
  const channel = new MessageChannel();
  lease.channel = channel.port1;
  channel.port1.onmessage = async ({ data }) => {
    const { requestId, path, method, headers, body } = data;
    const channelPort = channel.port1;
    const base = new URL(`http://localhost:${lease.port}`);
    const url = URL.parse(path, base);
    if (!url || url.origin !== base.origin) {
      channelPort.postMessage({
        requestId,
        error: "Preview requests must stay on the guest port.",
      });
      return;
    }
    try {
      const signal = AbortSignal.any([lease.abort.signal, AbortSignal.timeout(10_000)]);
      const response = await lease.context.vm.fetch(url, { method, headers, body, signal });
      const contentEncoding = response.headers.get("content-encoding");
      if (contentEncoding && contentEncoding !== "identity") {
        await response.body?.cancel();
        throw new Error("The guest server returned an unsupported compressed HTTP response.");
      }
      channelPort.postMessage(
        {
          requestId,
          url: url.href,
          status: response.status,
          headers: guestHeaders.flatMap((name) => {
            const value = response.headers.get(name);
            return value === null ? [] : [[name, value]];
          }),
          body: response.body,
        },
        response.body ? [response.body] : [],
      );
    } catch (error) {
      channelPort.postMessage({ requestId, error: error.message ?? String(error) });
    }
  };
  iframe.contentWindow.postMessage({ type: "syntaxis-preview-connect", id }, lease.origin, [
    channel.port2,
  ]);
});
