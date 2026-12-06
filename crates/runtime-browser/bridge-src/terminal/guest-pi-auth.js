import { readJsonLines } from "./pi-transport.js";
import { piPrefix } from "./toolchains.mjs";

// Run Pi's published authentication methods inside Linux, with the same
// credential store as its chat process. Only prompts and status cross stdout.
const helper = String.raw`
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

const codexDeviceTokenUrl = "https://auth.openai.com/api/accounts/deviceauth/token";
const transientNetworkErrors = new Set([
  "EAI_AGAIN", "ECONNABORTED", "ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH",
  "ENETDOWN", "ENETUNREACH", "EPIPE", "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_SOCKET",
]);
const maxPollRetries = 3;

function fetchFailure(error) {
  return error instanceof TypeError && error.message === "fetch failed";
}

function networkErrorCode(error) {
  const cause = error.cause;
  const code = cause?.code ?? cause?.errors?.[0]?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : undefined;
}

function retryCodexDevicePolls() {
  const fetch = globalThis.fetch;
  let device;
  let previousResponseAt;

  // This process runs one login. Pi still owns the device flow and credential writes.
  globalThis.fetch = async (url, options) => {
    if (!device || url !== codexDeviceTokenUrl || options?.method !== "POST") {
      return fetch(url, options);
    }
    const now = performance.now();
    // Use the actual pause between polls to honor Pi's slow_down backoff.
    const interval = Math.max(device.interval, now - (previousResponseAt ?? now));
    for (let retries = 0; ; retries++) {
      options.signal.throwIfAborted();
      try {
        const response = await fetch(url, options);
        previousResponseAt = performance.now();
        return response;
      } catch (error) {
        const delay = interval * 2 ** (retries + 1);
        if (options.signal.aborted || !fetchFailure(error) ||
            !transientNetworkErrors.has(networkErrorCode(error)) ||
            retries >= maxPollRetries || performance.now() + delay >= device.expiresAt) {
          throw error;
        }
        await sleep(Math.ceil(delay), undefined, { signal: options.signal });
        if (performance.now() >= device.expiresAt) throw error;
      }
    }
  };

  return (event) => {
    if (event.type === "device_code") {
      device = {
        interval: Math.max(1000, (event.intervalSeconds ?? 5) * 1000),
        expiresAt: performance.now() + event.expiresInSeconds * 1000,
      };
    }
  };
}

const [runtimePath, operation, providerId, kind] = process.argv.slice(1);
const { ModelRuntime } = await import(runtimePath);
const runtime = await ModelRuntime.create({ allowModelNetwork: false });
const write = value => process.stdout.write(JSON.stringify(value) + "\n");

if (operation === "list") {
  const stored = new Set((await runtime.listCredentials()).map(credential => credential.providerId));
  const providers = runtime.getProviders().map(provider => {
    const status = runtime.getProviderAuthStatus(provider.id);
    const methods = [];
    if (provider.auth.apiKey?.login) methods.push({ kind: "api_key", label: provider.auth.apiKey.name });
    const oauth = provider.auth.oauth;
    if (oauth) methods.push({ kind: "oauth", label: oauth.loginLabel ?? oauth.name });
    return {
      id: provider.id,
      name: provider.name,
      configured: status.configured,
      can_logout: stored.has(provider.id),
      status: status.configured ? (status.label ?? (stored.has(provider.id) ? "Saved in Pi" : "Configured")) : "Not configured",
      methods,
    };
  });
  write(providers.sort((a, b) => a.name.localeCompare(b.name)));
} else if (operation === "logout") {
  if (!runtime.getProvider(providerId)) throw new Error("Unknown Pi provider.");
  await runtime.logout(providerId);
} else {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const abort = new AbortController();
  let nextId = 0;
  let pending;
  input.on("line", line => {
    const response = JSON.parse(line);
    if (response.id === pending?.id) pending.resolve(response.value);
  });
  input.once("close", () => {
    abort.abort();
    pending?.reject(abort.signal.reason);
  });
  try {
    const provider = runtime.getProvider(providerId);
    const method = kind === "oauth" ? provider?.auth.oauth : provider?.auth.apiKey;
    if (!method?.login) throw new Error("This Pi authentication method is unavailable.");
    const trackDeviceCode = providerId === "openai-codex" && kind === "oauth"
      ? retryCodexDevicePolls() : undefined;
    let loginOptions;
    if (providerId === "openai" && kind === "oauth") {
      const { SettingsManager } = await import(join(dirname(runtimePath), "settings-manager.js"));
      const settings = SettingsManager.create(process.cwd(), undefined, { projectTrusted: false });
      const id = settings.getOrCreateDeviceId();
      await settings.flush();
      loginOptions = { getDeviceId: () => id };
    }
    await runtime.login(providerId, kind, {
      signal: abort.signal,
      async prompt(prompt) {
        const id = ++nextId;
        pending = { id, ...Promise.withResolvers() };
        write({ type: "prompt", prompt: {
          id, kind: prompt.type, message: prompt.message, placeholder: prompt.placeholder ?? "",
          options: (prompt.options ?? []).map(({ id, label, description }) => ({ id, label, description: description ?? "" })),
        }});
        try { return await pending.promise; } finally { pending = undefined; }
      },
      notify(event) {
        trackDeviceCode?.(event);
        const url = event.url ?? event.verificationUri ?? "";
        write({ type: "event", event: {
          kind: event.type, message: event.message ?? event.instructions ?? "",
          url: url.startsWith("https://") ? url : "", user_code: event.userCode ?? "",
        }});
      },
    }, loginOptions);
    write({ type: "done" });
  } catch (error) {
    if (kind === "oauth" && fetchFailure(error)) {
      const target = providerId === "openai" || providerId === "openai-codex"
        ? "auth.openai.com" : "the provider";
      write({ type: "network_error", target, code: networkErrorCode(error) });
    } else {
      write({ type: "error", message: error.message });
    }
  } finally {
    input.close();
    process.stdin.pause();
  }
}
`;

const cwd = "/workspace";
const runtimePath = `${piPrefix}/lib/node_modules/@earendil-works/pi-coding-agent/dist/core/model-runtime.js`;
const encoder = new TextEncoder();
const args = (...params) => ["--input-type=module", "-e", helper, runtimePath, ...params];

export class GuestPiAuth {
  flow;

  constructor(vm, install, credentialsChanged) {
    this.vm = vm;
    this.install = install;
    this.credentialsChanged = credentialsChanged;
  }

  async request(operation, ...params) {
    if (operation === "list" || operation === "logout") {
      await this.install();
      const result = await this.vm.exec("node", args(operation, ...params), {
        cwd,
        maxBuffer: 1024 * 1024,
        signal: AbortSignal.timeout(90_000),
      });
      if (result.exitCode !== 0)
        throw new Error(result.stderr.trim() || "Pi provider request failed.");
      if (operation === "list") return JSON.parse(result.stdout);
      this.credentialsChanged();
      return null;
    }
    if (operation === "start") return this.start(...params);
    const [id, promptId, value] = params;
    const flow = this.flow;
    if (operation === "cancel") {
      if (flow?.state.id === id) {
        flow.stop();
        this.flow = undefined;
      }
      return null;
    }
    if (!flow || flow.state.id !== id) throw new Error("This Pi sign-in is no longer available.");
    if (operation === "status") return flow.state;
    if (flow.state.prompt?.id !== promptId) throw new Error("This Pi sign-in prompt has expired.");
    const bytes = encoder.encode(JSON.stringify({ id: promptId, value }) + "\n");
    if (bytes.length > 128 * 1024) throw new Error("Pi sign-in responses are limited to 128 KiB.");
    flow.state.prompt = null;
    await flow.writer.write(bytes);
    return null;
  }

  async start(provider, kind) {
    this.flow?.stop();
    const state = {
      id: crypto.randomUUID(),
      provider_id: provider,
      prompt: null,
      events: [],
      complete: false,
      error: null,
    };
    const flow = { state, stop() {} };
    this.flow = flow;
    try {
      await this.install();
      const child = await this.vm.spawn("node", args("login", provider, kind), { cwd, pty: false });
      if (this.flow !== flow) {
        await child.close();
        throw new Error("Pi sign-in was cancelled.");
      }
      flow.writer = child.stdin.getWriter();
      const deadline = AbortSignal.timeout(15 * 60_000);
      const timeout = () => finish("Pi sign-in timed out. Start a new sign-in to try again.");
      const finish = (error) => {
        if (this.flow !== flow || state.complete || state.error) return;
        state.prompt = null;
        state.error = error ?? null;
        state.complete = !error;
        if (state.complete) this.credentialsChanged();
        flow.stop();
      };
      flow.stop = () => {
        deadline.removeEventListener("abort", timeout);
        child.close().catch(() => {});
      };
      deadline.addEventListener("abort", timeout, { once: true });
      child.stderr.pipeTo(new WritableStream()).catch(() => {});
      readJsonLines(child.stdout, (frame) => {
        switch (frame.type) {
          case "prompt":
            state.prompt = frame.prompt;
            break;
          case "event":
            state.events.push(frame.event);
            if (state.events.length > 32) state.events.shift();
            break;
          case "done":
            finish();
            break;
          case "error":
            finish(frame.message || "Pi sign-in failed.");
            break;
          case "network_error": {
            const detail = frame.code ? ` (${frame.code})` : "";
            finish(
              `The Linux guest could not complete an HTTPS request to ${frame.target}${detail}. Check Settings → Wisp relay, then retry sign-in.`,
            );
            break;
          }
        }
      }).then(
        () => finish("Pi sign-in exited unexpectedly."),
        (error) => finish(error.message),
      );
      child.ended.catch((error) => finish(error.message));
      return state;
    } catch (error) {
      if (this.flow === flow) this.flow = undefined;
      throw error;
    }
  }
}
