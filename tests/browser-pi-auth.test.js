import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import { GuestPiAuth } from "../crates/runtime-browser/bridge-src/terminal/guest-pi-auth.js";

const mockProvider = String.raw`
import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";

const scenario = process.env.SYNTAXIS_AUTH_TEST;
const access = "header." + Buffer.from(JSON.stringify({
  "https://api.openai.com/auth": { chatgpt_account_id: "mock-account" },
})).toString("base64url") + ".signature";
let polls = 0;

function fail(code) {
  throw new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) });
}

globalThis.fetch = async (url, options) => {
  const { origin, pathname } = new URL(url);
  assert.equal(origin, "https://auth.openai.com");
  assert.equal(options.method, "POST");
  appendFileSync("requests", pathname + " " + performance.now() + "\n");
  if (pathname === "/api/accounts/deviceauth/usercode") {
    return Response.json({ device_auth_id: "mock-id", user_code: "mock-code", interval: 1 });
  }
  if (pathname === "/api/accounts/deviceauth/token") {
    assert.deepEqual(JSON.parse(options.body), { device_auth_id: "mock-id", user_code: "mock-code" });
    polls++;
    if (scenario === "cancel") fail("ECONNRESET");
    if (scenario === "certificate") fail("CERT_HAS_EXPIRED");
    if (scenario === "denied") return Response.json({ error: "access_denied" }, { status: 400 });
    if (scenario === "recover" && polls === 1) return new Response(null, { status: 403 });
    if (scenario === "recover" && polls === 2) fail("UND_ERR_CONNECT_TIMEOUT");
    return Response.json({ authorization_code: "mock-auth", code_verifier: "mock-verifier" });
  }
  assert.equal(pathname, "/oauth/token");
  if (scenario === "exchange") fail("ECONNRESET");
  return Response.json({ access_token: access, refresh_token: "mock-refresh", expires_in: 3600 });
};
`;
const preload = "data:text/javascript;base64," + Buffer.from(mockProvider).toString("base64");
const userCode = "/api/accounts/deviceauth/usercode";
const poll = "/api/accounts/deviceauth/token";
const exchange = "/oauth/token";

async function waitFor(read) {
  const deadline = AbortSignal.timeout(8_000);
  for (;;) {
    deadline.throwIfAborted();
    const value = await read();
    if (value) return value;
    await Bun.sleep(10);
  }
}

for (const [scenario, label] of [
  ["recover", "recovers a failed poll using the existing device code"],
  ["certificate", "reports certificate errors without retrying"],
  ["denied", "stops when the provider denies authorization"],
  ["exchange", "reports a failed token exchange without retrying"],
  ["cancel", "stops after cancellation during backoff"],
]) {
  test(`browser Codex sign-in ${label}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "syntaxis-browser-auth-"));
    const runtime = join(getPackageDir(), "dist/core/model-runtime.js");
    let child;
    let stderr;
    let credentialChanges = 0;
    const auth = new GuestPiAuth(
      {
        async spawn(command, args) {
          child = Bun.spawn(
            [command, "--import", preload, ...args.slice(0, 3), runtime, ...args.slice(4)],
            {
              cwd: root,
              env: {
                PATH: process.env.PATH,
                PI_CODING_AGENT_DIR: join(root, "agent"),
                SYNTAXIS_AUTH_TEST: scenario,
              },
              stdin: "pipe",
              stdout: "pipe",
              stderr: "pipe",
            },
          );
          const [stderrStream, diagnostics] = child.stderr.tee();
          stderr = new Response(diagnostics).text();
          return {
            stdin: new WritableStream({
              write(bytes) {
                child.stdin.write(bytes);
                child.stdin.flush();
              },
            }),
            stdout: child.stdout,
            stderr: stderrStream,
            ended: child.exited,
            async close() {
              child.kill();
              await child.exited;
            },
          };
        },
      },
      async () => {},
      () => {
        credentialChanges++;
      },
    );
    const requests = async () => {
      const trace = await readFile(join(root, "requests"), "utf8");
      return trace
        .trim()
        .split("\n")
        .map((line) => line.split(" "));
    };
    try {
      const { id } = await auth.start("openai-codex", "oauth");
      const status = () => auth.request("status", id);
      const prompt = await waitFor(async () => {
        const state = await status();
        if (state.error) throw new Error(state.error + "\n" + (await stderr));
        return state.prompt;
      });
      await auth.request("respond", id, prompt.id, "device_code");
      if (scenario === "cancel") {
        await waitFor(async () =>
          (await requests().catch(() => [])).some(([path]) => path === poll),
        );
        await auth.request("cancel", id);
        await child.exited;
        expect((await requests()).map(([path]) => path)).toEqual([userCode, poll]);
        expect(credentialChanges).toBe(0);
        return;
      }

      const result = await waitFor(async () => {
        const state = await status();
        return (state.complete || state.error) && state;
      });
      expect(result.events.map(({ user_code }) => user_code)).toContain("mock-code");
      const trace = await requests();
      const paths = trace.map(([path]) => path);
      if (scenario === "recover") {
        expect(result.error).toBeNull();
        expect(result.complete).toBe(true);
        expect(credentialChanges).toBe(1);
        expect(paths).toEqual([userCode, poll, poll, poll, exchange]);
        expect(Number(trace[3][1]) - Number(trace[2][1])).toBeGreaterThanOrEqual(1950);
      } else if (scenario === "denied") {
        expect(credentialChanges).toBe(0);
        expect(result.error).toContain("access_denied");
        expect(paths).toEqual([userCode, poll]);
      } else {
        expect(credentialChanges).toBe(0);
        const code = scenario === "certificate" ? "CERT_HAS_EXPIRED" : "ECONNRESET";
        expect(result.error).toContain(`auth.openai.com (${code})`);
        expect(paths).toEqual(
          scenario === "certificate" ? [userCode, poll] : [userCode, poll, exchange],
        );
      }
    } finally {
      if (child) {
        child.kill();
        await child.exited;
      }
      await rm(root, { recursive: true, force: true });
    }
  }, 15_000);
}
