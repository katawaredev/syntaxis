import { once } from "node:events";
import { Duplex } from "node:stream";
import { connect } from "node:tls";
import { wispBackend } from "unkernel/web";
import {
  hostsForProvider,
  providerModelHosts,
  wispProviderHosts,
} from "../services/wisp/provider-hosts.mjs";

const [relayUrl, appUrl, ...providers] = process.argv.slice(2);
if (!relayUrl || !appUrl) {
  throw new Error(
    "Usage: node scripts/check-wisp-providers.mjs <relay-url> <browser-origin> [provider-id ...]",
  );
}
const endpoint = new URL(relayUrl);
const browser = new URL(appUrl);
if (
  !["ws:", "wss:"].includes(endpoint.protocol) ||
  !["http:", "https:"].includes(browser.protocol)
) {
  throw new Error("Use a WebSocket URL for the relay and an HTTP(S) origin for the browser app.");
}
if (endpoint.pathname === "/") endpoint.pathname = "/wisp/";
for (const provider of providers) {
  if (!Object.hasOwn(providerModelHosts, provider) || !providerModelHosts[provider]) {
    throw new Error(`${provider} has no reviewed default relay hosts.`);
  }
}
const hosts = providers.length
  ? [...new Set(providers.flatMap(hostsForProvider))].sort()
  : wispProviderHosts;
const relay = wispBackend(endpoint.href, { headers: { Origin: browser.origin }, log: console.log });

async function checkTls(host) {
  const socket = new Duplex({
    read() {},
    write(data, _encoding, callback) {
      stream.write(data);
      callback();
    },
    destroy(error, callback) {
      stream.destroy();
      callback(error);
    },
  });
  const stream = relay.connect(
    { host, port: 443 },
    {
      onConnect() {},
      onData: (data) => socket.push(Buffer.from(data)),
      onDrain() {},
      onEnd: () => socket.push(null),
      onClose: (error) => socket.destroy(error ?? new Error("Wisp stream closed during TLS setup")),
    },
  );
  const tls = connect({ socket, servername: host });
  try {
    await once(tls, "secureConnect", { signal: AbortSignal.timeout(15_000) });
  } finally {
    tls.destroy();
    socket.destroy();
  }
}

try {
  for (const host of hosts) {
    try {
      await checkTls(host);
      console.log(`OK ${host}`);
    } catch (error) {
      console.error(`FAILED ${host} (${error.cause?.message ?? error.message})`);
      process.exitCode = 1;
      if (error.message === "wisp server unavailable") break;
    }
  }
} finally {
  relay.close();
}
