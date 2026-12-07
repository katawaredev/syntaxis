const bootstrapPath = "/__syntaxis_preview__.html";
const leaseParameter = "__syntaxis_preview";
const nextParameter = "__syntaxis_next";
// The preview host's own files, served before a frame has a session.
const hostFiles = new Set([bootstrapPath, "/preview-bootstrap.js", "/preview-worker.js"]);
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
  // A reconnecting bootstrap learns its lease ID from the app (see fetch below).
  const reconnecting = source.hash === "" && source.searchParams.has("next");
  if (
    source.origin !== self.location.origin ||
    source.pathname !== bootstrapPath ||
    (source.hash !== `#${id}` && !reconnecting) ||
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
      discard(data?.body);
    }
  };
  waiting.set(id, { session, bootstrap: event.source.id });
  setTimeout(() => waiting.delete(id), 15_000);
  ack.postMessage(true);
  ack.close();
});

// A body is a ReadableStream, or a Blob where streams cannot be transferred.
function discard(body) {
  if (typeof body?.cancel === "function") body.cancel().catch(() => {});
}

function plain(message, status) {
  return new Response(message, {
    status,
    headers: { ...isolation, "Content-Type": "text/plain; charset=utf-8" },
  });
}

const tooLarge = Symbol("too large");

async function upload(request) {
  if (request.method === "GET" || request.method === "HEAD") return null;
  if (Number(request.headers.get("content-length")) > maxUpload) return tooLarge;
  // Firefox does not expose Request.body; read the whole body there.
  if (request.body === undefined) {
    const blob = await request.blob();
    if (blob.size > maxUpload) return tooLarge;
    return blob.size ? blob : null;
  }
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
      return tooLarge;
    }
    chunks.push(value);
  }
}

async function forward(session, request, url) {
  try {
    const body = await upload(request);
    if (body === tooLarge) return plain("Preview upload exceeds 2 MiB.", 413);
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
        discard(result.body);
        return plain("This redirect leaves the guest server.", 502);
      }
      responseHeaders.set("location", destination.pathname + destination.search + destination.hash);
    }
    responseHeaders.set("Cache-Control", "no-store");
    for (const [name, value] of Object.entries(isolation)) responseHeaders.set(name, value);
    // WebKit gives navigations no clientId; a same-origin referrer identifies
    // the frame instead (see navigationSession). Cross-origin requests get none.
    responseHeaders.set("Referrer-Policy", "same-origin");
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

const withoutHash = (value) => value.split("#", 1)[0];

// WebKit leaves FetchEvent.clientId empty for navigations. A guest page sends a
// same-origin referrer, so the session is the one whose frames show that page.
async function navigationSession(event) {
  const referrer = URL.parse(event.request.referrer);
  if (referrer?.origin !== self.location.origin) return undefined;
  const clients = await self.clients.matchAll({ type: "window" });
  const sessions = new Set(
    clients
      .filter((client) => withoutHash(client.url) === withoutHash(referrer.href))
      .map((client) => frames.get(client.id))
      .filter(Boolean),
  );
  return sessions.size === 1 ? sessions.values().next().value : undefined;
}

function reconnect(event, url) {
  // A GET navigation reconnects through the bootstrap, which then opens the
  // requested page. A lease that did not match would loop, and a form post
  // would lose its body, so those report the disconnect instead.
  if (
    (event.request.method === "GET" || event.request.method === "HEAD") &&
    !url.searchParams.has(leaseParameter)
  ) {
    const next = encodeURIComponent(url.pathname + url.search);
    return new Response(null, {
      status: 302,
      headers: { ...isolation, Location: `${bootstrapPath}?next=${next}` },
    });
  }
  return plain("Preview disconnected. Reload the preview to reconnect.", 503);
}

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  let session = frames.get(event.clientId);
  const navigation = event.request.mode === "navigate" && event.resultingClientId;
  if (navigation) {
    const id = url.searchParams.get(leaseParameter);
    const pending = waiting.get(id);
    // The lease ID is a single-use, short-lived secret. Chromium also names the
    // bootstrap that navigated; WebKit names no client.
    if (pending && (pending.bootstrap === event.clientId || event.clientId === "")) {
      waiting.delete(id);
      session = pending.session;
      // Redirect to the real page before loading an app that inspects its URL.
      frames.set(event.resultingClientId, session);
      const next = URL.parse(url.searchParams.get(nextParameter) ?? "/", self.location.origin);
      const location =
        next?.origin === self.location.origin ? next.pathname + next.search + next.hash : "/";
      event.respondWith(
        new Response(null, { status: 302, headers: { ...isolation, Location: location } }),
      );
      return;
    }
    session ??= frames.get(event.resultingClientId);
    if (session) {
      frames.delete(event.clientId);
      frames.set(event.resultingClientId, session);
    }
  }
  if (session) {
    event.respondWith(forward(session, event.request, url));
    return;
  }
  if (hostFiles.has(url.pathname)) return;
  // Browsers stop an idle worker, which loses every session.
  if (navigation) {
    event.respondWith(
      navigationSession(event).then((found) => {
        if (!found) return reconnect(event, url);
        frames.set(event.resultingClientId, found);
        return forward(found, event.request, url);
      }),
    );
    return;
  }
  event.respondWith(plain("Preview disconnected. Reload the preview to reconnect.", 503));
});
