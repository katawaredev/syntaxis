const GITHUB_ORIGIN = "https://github.com";
const REPOSITORY_PATH =
  /^\/[a-z0-9-]+\/([a-z0-9_.-]+)\/(info\/refs|git-upload-pack|git-receive-pack)$/i;
const SERVICES = new Set(["git-upload-pack", "git-receive-pack"]);
const RESPONSE_HEADERS = {
  "cache-control": "no-store",
  "cross-origin-resource-policy": "same-origin",
  "x-content-type-options": "nosniff",
};

function error(status, message) {
  return new Response(message, { status, headers: RESPONSE_HEADERS });
}

export default {
  async fetch(request) {
    const { method, headers } = request;
    const { origin, searchParams } = new URL(request.url);
    // Browsers that run the app send Fetch Metadata. Requiring it keeps casual
    // non-browser clients from using the relay as a general GitHub proxy.
    const requestOrigin = headers.get("origin");
    if (
      headers.get("sec-fetch-site") !== "same-origin" ||
      (requestOrigin && requestOrigin !== origin)
    ) {
      return error(403, "The GitHub relay accepts same-origin requests.");
    }
    if (method !== "GET" && method !== "POST") {
      return new Response("Use GET or POST.", {
        status: 405,
        headers: { ...RESPONSE_HEADERS, allow: "GET, POST" },
      });
    }

    const path = searchParams.get("path") ?? "";
    const match = REPOSITORY_PATH.exec(path);
    if (!match || match[1] === "." || match[1] === "..") {
      return error(400, "Expected a GitHub repository Smart HTTP path.");
    }
    const route = match[2];
    const service = method === "GET" ? searchParams.get("service") : route;
    if (
      !SERVICES.has(service) ||
      (method === "GET" ? route !== "info/refs" : searchParams.has("service"))
    ) {
      return error(400, "Invalid Git Smart HTTP operation.");
    }
    const contentType =
      "application/x-" + service + (method === "GET" ? "-advertisement" : "-result");
    const upstream = new URL(path, GITHUB_ORIGIN);
    const upstreamHeaders = new Headers({ accept: contentType });
    for (const name of ["authorization", "git-protocol"]) {
      const value = headers.get(name);
      if (value) upstreamHeaders.set(name, value);
    }
    if (method === "GET") {
      upstream.searchParams.set("service", service);
    } else {
      const requestType = `application/x-${service}-request`;
      if (!request.body || headers.get("content-type") !== requestType) {
        return error(415, "Expected a Git Smart HTTP request body.");
      }
      upstreamHeaders.set("content-type", requestType);
    }

    let response;
    try {
      response = await globalThis.fetch(upstream, {
        method,
        headers: upstreamHeaders,
        body: request.body,
        duplex: "half",
        redirect: "error",
        signal: request.signal,
      });
    } catch {
      return error(502, "Could not reach the GitHub Git endpoint.");
    }

    const upstreamType = response.headers.get("content-type")?.split(";", 1)[0];
    if (response.status === 200 && upstreamType === contentType) {
      return new Response(response.body, {
        headers: { ...RESPONSE_HEADERS, "content-type": contentType },
      });
    }
    if (response.status >= 400 && upstreamType === "text/plain") {
      return new Response(response.body, {
        status: response.status,
        headers: { ...RESPONSE_HEADERS, "content-type": "text/plain; charset=utf-8" },
      });
    }
    await response.body?.cancel();
    return response.status >= 400
      ? error(response.status, "GitHub rejected the Git request.")
      : error(502, "GitHub did not return a Git Smart HTTP response.");
  },
};
