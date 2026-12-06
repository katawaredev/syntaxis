import { spawn } from "node:child_process";
import { once } from "node:events";
import { constants } from "node:os";
import { createWispRelay } from "../services/wisp/relay.mjs";
import { createPreviewHost } from "./serve-browser-preview.mjs";

const [host, port] = process.argv.slice(2);
const origins = new Set(
  ["127.0.0.1", "localhost", "[::1]"].map((address) => new URL(`http://${address}:${port}`).origin),
);
const relay = createWispRelay(origins);
relay.listen(0, "127.0.0.1");
await once(relay, "listening");
const relayPort = relay.address().port;
console.log(`Local Wisp relay listening on ws://127.0.0.1:${relayPort}/wisp/`);

let previewOrigin = process.env.SYNTAXIS_BROWSER_PREVIEW_ORIGIN;
if (!previewOrigin) {
  const preview = createPreviewHost({ frameAncestors: origins });
  preview.listen(0, "127.0.0.1");
  await once(preview, "listening");
  previewOrigin = `http://syntaxis-preview.localhost:${preview.address().port}`;
  console.log(`Linux preview host listening on ${previewOrigin}`);
}

const dx = spawn(
  "dx",
  [
    "serve",
    "--package",
    "syntaxis-browser",
    "--platform",
    "web",
    "--cross-origin-policy",
    "--debug-symbols",
    "false",
    "--addr",
    host,
    "--port",
    port,
  ],
  {
    stdio: "inherit",
    env: {
      ...process.env,
      CARGO_PROFILE_WASM_DEV_DEBUG: "0",
      SYNTAXIS_DEV_WISP_PORT: String(relayPort),
      SYNTAXIS_BROWSER_PREVIEW_ORIGIN: previewOrigin,
    },
  },
);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => dx.kill(signal));
}
try {
  const [code, signal] = await once(dx, "exit");
  // Exiting also closes any upgraded WebSocket connections owned by the relay.
  process.exit(code ?? 128 + constants.signals[signal]);
} catch (error) {
  console.error(`Could not start dx serve: ${error.message}`);
  process.exit(1);
}
