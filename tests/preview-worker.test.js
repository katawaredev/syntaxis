import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// Runs the preview host's service worker against a fake worker global.
const source = readFileSync(
  new URL("../apps/browser/preview-host/preview-worker.js", import.meta.url),
  "utf8",
);
const listeners = {};
let windowClients = [];
const worker = {
  location: new URL("https://preview.test/"),
  clients: { matchAll: async () => windowClients },
  addEventListener: (type, listener) => {
    listeners[type] = listener;
  },
  skipWaiting: async () => {},
};
new Function("self", source)(worker);

const id = "0b5e1e9c-6a43-4f43-9f61-3f3e5f1f0a11";

function fetchEvent(
  path,
  { mode = "cors", clientId = "", resultingClientId = "", request, referrer, method } = {},
) {
  const event = {
    request:
      request ?? new Request(new URL(path, worker.location), { mode: "same-origin", method }),
    clientId,
    resultingClientId,
    response: undefined,
    respondWith(response) {
      event.response = Promise.resolve(response);
    },
  };
  if (mode === "navigate") Object.defineProperty(event.request, "mode", { value: "navigate" });
  // Bun's Request ignores the referrer option.
  if (referrer) Object.defineProperty(event.request, "referrer", { value: referrer });
  listeners.fetch(event);
  return event;
}

async function connect(sourceUrl) {
  const app = new MessageChannel();
  const ack = new MessageChannel();
  const accepted = new Promise((resolve) => {
    ack.port1.onmessage = ({ data }) => resolve(data);
  });
  listeners.message({
    data: { type: "connect", id, appOrigin: "https://app.test" },
    ports: [app.port2, ack.port2],
    source: { url: sourceUrl, id: "bootstrap-client" },
  });
  expect(await accepted).toBe(true);
  return app.port1;
}

test("a restarted preview worker reconnects navigations and rejects orphaned requests", async () => {
  const navigation = fetchEvent("/docs/page?tab=2", {
    mode: "navigate",
    clientId: "guest-page",
    resultingClientId: "next-page",
  });
  const redirect = await navigation.response;
  expect(redirect.status).toBe(302);
  expect(redirect.headers.get("location")).toBe(
    `/__syntaxis_preview__.html?next=${encodeURIComponent("/docs/page?tab=2")}`,
  );
  const orphan = await fetchEvent("/assets/chunk.js", { clientId: "guest-page" }).response;
  expect(orphan.status).toBe(503);
  expect(fetchEvent("/preview-bootstrap.js", { clientId: "bootstrap-client" }).response).toBe(
    undefined,
  );

  const app = await connect("https://preview.test/__syntaxis_preview__.html?next=%2Fdocs%2Fpage");
  const lease = fetchEvent(`/?__syntaxis_preview=${id}&__syntaxis_next=%2Fdocs%2Fpage`, {
    mode: "navigate",
    clientId: "bootstrap-client",
    resultingClientId: "guest-frame",
  });
  expect((await lease.response).headers.get("location")).toBe("/docs/page");

  app.onmessage = ({ data }) =>
    app.postMessage({
      requestId: data.requestId,
      url: "http://localhost:3000/docs/page",
      status: 200,
      headers: [["content-type", "text/plain"]],
      body: new Blob([`${data.method} ${data.path}`]),
    });
  const page = await fetchEvent("/docs/page", { clientId: "guest-frame" }).response;
  expect(await page.text()).toBe("GET /docs/page");
});

test("lease redirects stay on the preview origin", async () => {
  for (const next of ["//evil.test/x", "/\\evil.test/x", "https://evil.test/x"]) {
    await connect(`https://preview.test/__syntaxis_preview__.html#${id}`);
    const lease = fetchEvent(
      `/?__syntaxis_preview=${id}&__syntaxis_next=${encodeURIComponent(next)}`,
      { mode: "navigate", clientId: "bootstrap-client", resultingClientId: "frame" },
    );
    expect((await lease.response).headers.get("location")).toBe("/");
  }
});

test("uploads without Request.body, as in Firefox, are forwarded whole", async () => {
  const app = await connect(`https://preview.test/__syntaxis_preview__.html#${id}`);
  await fetchEvent(`/?__syntaxis_preview=${id}`, {
    mode: "navigate",
    clientId: "bootstrap-client",
    resultingClientId: "form-frame",
  }).response;
  const received = new Promise((resolve) => {
    app.onmessage = async ({ data }) => {
      resolve(await data.body.text());
      app.postMessage({ requestId: data.requestId, url: "http://localhost:3000/", status: 204 });
    };
  });
  const firefoxRequest = {
    url: "https://preview.test/submit",
    mode: "same-origin",
    method: "POST",
    headers: new Headers({ "content-type": "text/plain", "content-length": "5" }),
    body: undefined,
    blob: async () => new Blob(["hello"]),
  };
  const response = await fetchEvent("/submit", {
    clientId: "form-frame",
    request: firefoxRequest,
  }).response;
  expect(response.status).toBe(204);
  expect(await received).toBe("hello");
  const large = await fetchEvent("/submit", {
    clientId: "form-frame",
    request: {
      ...firefoxRequest,
      headers: new Headers({ "content-length": String(3 * 1024 * 1024) }),
    },
  }).response;
  expect(large.status).toBe(413);
});

test("WebKit navigations without a clientId find their session", async () => {
  const app = await connect(`https://preview.test/__syntaxis_preview__.html#${id}`);
  // WebKit names no client for the bootstrap's navigation to the lease.
  const lease = await fetchEvent(`/?__syntaxis_preview=${id}`, {
    mode: "navigate",
    resultingClientId: "webkit-page",
  }).response;
  expect(lease.headers.get("location")).toBe("/");
  app.onmessage = ({ data }) =>
    app.postMessage({
      requestId: data.requestId,
      url: "http://localhost:3000/",
      status: 200,
      headers: [["content-type", "text/plain"]],
      body: new Blob([`${data.method} ${data.path}`]),
    });
  const home = await fetchEvent("/", { clientId: "webkit-page" }).response;
  expect(home.headers.get("referrer-policy")).toBe("same-origin");

  // A link click: no clientId, but the guest page's URL as referrer.
  windowClients = [{ id: "webkit-page", url: "https://preview.test/" }];
  const linked = await fetchEvent("/docs", {
    mode: "navigate",
    resultingClientId: "webkit-docs",
    referrer: "https://preview.test/",
  }).response;
  expect(await linked.text()).toBe("GET /docs");
  const posted = await fetchEvent("/form", {
    mode: "navigate",
    method: "POST",
    resultingClientId: "webkit-form",
    referrer: "https://preview.test/",
  }).response;
  expect(await posted.text()).toBe("POST /form");
  windowClients = [];
});

test("unmatched navigations neither loop nor drop a form post", async () => {
  const stale = await fetchEvent(`/?__syntaxis_preview=${id}&__syntaxis_next=%2F`, {
    mode: "navigate",
    resultingClientId: "late-page",
  }).response;
  expect(stale.status).toBe(503);
  const post = await fetchEvent("/submit", {
    mode: "navigate",
    method: "POST",
    resultingClientId: "orphan-form",
  }).response;
  expect(post.status).toBe(503);
});
