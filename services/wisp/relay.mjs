import { createServer } from "node:http";
import { logging, server as wisp } from "@mercuryworkshop/wisp-js/server";
import { wispGitHosts, wispProviderHosts } from "./provider-hosts.mjs";

// This relay carries HTTPS for common terminal workflows.
Object.assign(wisp.options, {
  port_whitelist: [443],
  hostname_whitelist: [
    /^(github\.com|api\.github\.com|codeload\.github\.com|raw\.githubusercontent\.com|release-assets\.githubusercontent\.com)$/i,
    /^(registry\.npmjs\.org|dl-cdn\.alpinelinux\.org|pypi\.org|files\.pythonhosted\.org)$/i,
    /^(api\.nuget\.org|ui\.shadcn\.com)$/i,
    ...wispGitHosts.map((host) => new RegExp(`^${RegExp.escape(host)}$`, "i")),
    ...wispProviderHosts.map((host) => new RegExp(`^${RegExp.escape(host)}$`, "i")),
  ],
  allow_direct_ip: false,
  allow_private_ips: false,
  allow_loopback_ips: false,
  allow_udp_streams: false,
  parse_real_ip: false,
  // Wisp 0.5.4 registers the incoming stream before comparing the count
  // against these limits. Allow four live streams per host and eight total.
  stream_limit_per_host: 5,
  stream_limit_total: 9,
});
logging.set_level(logging.WARN);

export function createWispRelay(origins) {
  let connections = 0;
  const http = createServer((request, response) => {
    if (origins.has(request.headers.origin)) {
      response.setHeader("Access-Control-Allow-Origin", request.headers.origin);
      response.setHeader("Vary", "Origin");
    }
    response
      .writeHead(request.url === "/health" ? 200 : 404, {
        "Cross-Origin-Resource-Policy": "cross-origin",
      })
      .end();
  });
  http.on("upgrade", (request, socket, head) => {
    if (!["/wisp/", "/"].includes(request.url) || !origins.has(request.headers.origin)) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    if (connections >= 16) {
      socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      return;
    }
    connections++;
    const lifetime = setTimeout(() => socket.destroy(), 30 * 60_000);
    socket.once("close", () => {
      connections--;
      clearTimeout(lifetime);
    });
    wisp.routeRequest(request, socket, head);
  });
  return http;
}

if (import.meta.main) {
  const origins = new Set(
    (process.env.WISP_ALLOWED_ORIGINS ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean)
      .map((value) => new URL(value).origin),
  );
  if (!origins.size || origins.has("null")) throw new Error("Set WISP_ALLOWED_ORIGINS first.");

  const http = createWispRelay(origins);
  http.listen(Number(process.env.PORT ?? 10_000), process.env.WISP_BIND ?? "127.0.0.1", () => {
    console.log(`Wisp relay listening on port ${http.address().port}`);
  });
}
