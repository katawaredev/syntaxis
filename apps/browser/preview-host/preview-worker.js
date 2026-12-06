const bootstrapPath = "/__syntaxis_preview__.html";
const leaseParameter = "__syntaxis_preview";
const waiting = new Map();
const frames = new Map();
const forwardedHeaders = ["accept", "content-type", "if-modified-since", "if-none-match", "range"];
const maxUpload = 2 * 1024 * 1024;
const isolation = {
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "cross-origin",
};

self.addEventListener("install", (event) => event.waitUntil(self.skipWaiting()));

self.addEventListener("message", (event) => {
  if (event.data?.type !== "connect" || event.ports.length !== 2 || !event.source?.url) return;
  const source = new URL(event.source.url);
  const { id, appOrigin } = event.data;
  if (
    source.origin !== self.location.origin ||
    source.pathname !== bootstrapPath ||
    source.hash !== `#${id}` ||
    !/^[0-9a-f-]{36}$/.test(id) ||
    !/^https?:\/\/[^/]+$/.test(appOrigin) ||
    URL.parse(appOrigin)?.origin !== appOrigin
  )
    return;

  const [port, ack] = event.ports;
  const session = { port, appOrigin, calls: new Map() };
  let nextRequest = 0;
  session.request = (request) =>
    new Promise((resolve, reject) => {
      const requestId = ++nextRequest;
      const timeout = setTimeout(() => {
        session.calls.delete(requestId);
        reject(new Error("The Linux server did not respond."));
      }, 12_000);
      session.calls.set(requestId, (value) => {
        clearTimeout(timeout);
        resolve(value);
      });
      port.postMessage({ ...request, requestId });
    });
  port.onmessage = ({ data }) => {
    if (data?.closed) {
      waiting.delete(id);
      for (const [client, active] of frames) {
        if (active === session) frames.delete(client);
      }
      for (const complete of session.calls.values()) complete({ error: "Preview was closed." });
      session.calls.clear();
      port.close();
      return;
    }
    const complete = session.calls.get(data?.requestId);
    if (complete) {
      session.calls.delete(data.requestId);
      complete(data);
    } else {
      data?.body?.cancel().catch(() => {});
    }
  };
  waiting.set(id, { session, bootstrap: event.source.id });
  setTimeout(() => waiting.delete(id), 15_000);
  ack.postMessage(true);
  ack.close();
});

function plain(message, status) {
  return new Response(message, {
    status,
    headers: { ...isolation, "Content-Type": "text/plain; charset=utf-8" },
  });
}

async function upload(request) {
  if (!request.body) return null;
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) return new Blob(chunks);
    size += value.length;
    if (size > maxUpload) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
}

async function forward(session, request, url) {
  try {
    const body = await upload(request);
    if (request.body && body === null) return plain("Preview upload exceeds 2 MiB.", 413);
    const headers = forwardedHeaders.flatMap((name) => {
      const value = request.headers.get(name);
      return value === null ? [] : [[name, value]];
    });
    const result = await session.request({
      method: request.method,
      path: url.pathname + url.search,
      headers,
      body,
    });
    if (result.error) return plain(result.error, 502);
    const responseHeaders = new Headers(result.headers);
    const redirect = responseHeaders.get("location");
    if (redirect) {
      const expected = new URL(result.url);
      const destination = URL.parse(redirect, expected);
      if (!destination || destination.origin !== expected.origin) {
        await result.body?.cancel();
        return plain("This redirect leaves the guest server.", 502);
      }
      responseHeaders.set("location", destination.pathname + destination.search + destination.hash);
    }
    responseHeaders.set("Cache-Control", "no-store");
    for (const [name, value] of Object.entries(isolation)) responseHeaders.set(name, value);
    responseHeaders.set("Referrer-Policy", "no-referrer");
    responseHeaders.set("X-Content-Type-Options", "nosniff");
    responseHeaders.set(
      "Content-Security-Policy",
      `sandbox allow-scripts allow-same-origin allow-forms; frame-ancestors ${session.appOrigin}; default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; style-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'self'; form-action 'self'; frame-src 'none'; worker-src 'none'; object-src 'none'`,
    );
    return new Response(result.body, { status: result.status, headers: responseHeaders });
  } catch (error) {
    return plain(error.message ?? String(error), 502);
  }
}

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  let session = frames.get(event.clientId);
  if (event.request.mode === "navigate" && event.resultingClientId) {
    const id = url.searchParams.get(leaseParameter);
    const pending = waiting.get(id);
    if (pending && pending.bootstrap === event.clientId) {
      waiting.delete(id);
      session = pending.session;
      // Redirect to the real root before loading an app that inspects its URL.
      frames.set(event.resultingClientId, session);
      event.respondWith(
        new Response(null, { status: 302, headers: { ...isolation, Location: "/" } }),
      );
      return;
    }
    session ??= frames.get(event.resultingClientId);
    if (session) {
      frames.delete(event.clientId);
      frames.set(event.resultingClientId, session);
    }
  }
  if (session) event.respondWith(forward(session, event.request, url));
});
