import { createServer } from "node:http";
import { logging, server as wisp } from "@mercuryworkshop/wisp-js/server";

const origins = new Set(
  (process.env.WISP_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean)
    .map((value) => new URL(value).origin),
);
if (!origins.size || origins.has("null")) throw new Error("Set WISP_ALLOWED_ORIGINS first.");

// This demo carries HTTPS for common terminal workflows. A user-supplied
// relay can choose its own set of destinations.
Object.assign(wisp.options, {
  port_whitelist: [443],
  hostname_whitelist: [
    /^(github\.com|api\.github\.com|codeload\.github\.com)$/i,
    /^(registry\.npmjs\.org|dl-cdn\.alpinelinux\.org|pypi\.org|files\.pythonhosted\.org)$/i,
    /^(api\.openai\.com|api\.anthropic\.com|generativelanguage\.googleapis\.com|api\.mistral\.ai|api\.groq\.com|api\.x\.ai|openrouter\.ai)$/i,
  ],
  allow_direct_ip: false,
  allow_private_ips: false,
  allow_loopback_ips: false,
  allow_udp_streams: false,
  parse_real_ip: false,
  stream_limit_per_host: 4,
  stream_limit_total: 8,
});
logging.set_level(logging.WARN);

let connections = 0;
const http = createServer((request, response) => {
  response
    .writeHead(request.url === "/health" ? 200 : 404, {
      "Cross-Origin-Resource-Policy": "cross-origin",
    })
    .end();
});
http.on("upgrade", (request, socket, head) => {
  if (request.url !== "/wisp/" || !origins.has(request.headers.origin)) {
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
http.listen(Number(process.env.PORT ?? 10_000), process.env.WISP_BIND ?? "127.0.0.1", () => {
  console.log(`Wisp relay listening on port ${http.address().port}`);
});
