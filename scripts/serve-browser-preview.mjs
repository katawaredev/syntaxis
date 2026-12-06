import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const host = new URL("../apps/browser/preview-host/", import.meta.url);
const files = new Map([
  ["/__syntaxis_preview__.html", "text/html"],
  ["/preview-bootstrap.js", "text/javascript"],
  ["/preview-worker.js", "text/javascript"],
]);

export function createPreviewHost({ frameAncestors = [] } = {}) {
  const ancestors = Array.from(frameAncestors, (origin) => new URL(origin).origin).join(" ");
  const framePolicy = ancestors ? `; frame-ancestors ${ancestors}` : "";
  const csp = `default-src 'none'; script-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'${framePolicy}`;
  return createServer(async (request, response) => {
    const path = new URL(request.url, "http://localhost").pathname;
    const type = files.get(path);
    if (!type) {
      response.writeHead(404).end("No guest preview is connected.");
      return;
    }
    try {
      const body = await readFile(new URL(path.slice(1), host));
      response
        .writeHead(200, {
          "Content-Type": type,
          "Cross-Origin-Embedder-Policy": "require-corp",
          "Cross-Origin-Resource-Policy": "cross-origin",
          "Content-Security-Policy": csp,
          "Referrer-Policy": "no-referrer",
          "X-Content-Type-Options": "nosniff",
        })
        .end(body);
    } catch {
      response.writeHead(500).end("Could not load the preview host.");
    }
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.argv[2] ?? 4175);
  createPreviewHost().listen(port, "127.0.0.1", () => {
    console.log(`Linux preview host listening on http://127.0.0.1:${port}`);
  });
}
