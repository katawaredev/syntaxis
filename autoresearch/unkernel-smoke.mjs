import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import puppeteer from "puppeteer-core";

import { createPreviewHost } from "../scripts/serve-browser-preview.mjs";
import { createWispRelay } from "../services/wisp/relay.mjs";

const root = resolve(import.meta.dirname, "../crates/runtime-browser/assets");
const errors = [];
const previewServer = createPreviewHost();
await new Promise((resolve) => previewServer.listen(0, "127.0.0.1", resolve));

const headers = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Content-Security-Policy": `default-src 'self'; connect-src 'self' http://127.0.0.1:* ws://127.0.0.1:*; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval'; worker-src 'self' blob:; frame-src http://127.0.0.1:${previewServer.address().port}`,
};
const server = createServer(async (request, response) => {
  if (request.url === "/favicon.ico") return response.writeHead(204, headers).end();
  if (request.url === "/")
    return response
      .writeHead(200, { ...headers, "content-type": "text/html" })
      .end(
        '<!doctype html><title>Unkernel integration</title><script src="/browser-terminal.bundle.js"></script>',
      );
  try {
    const path = resolve(
      root,
      `.${decodeURIComponent(new URL(request.url, "http://localhost").pathname)}`,
    );
    if (!path.startsWith(`${root}${sep}`)) throw new Error("Invalid asset path");
    const bytes = await readFile(path);
    const type =
      {
        ".wasm": "application/wasm",
        ".mjs": "application/javascript",
        ".js": "application/javascript",
      }[extname(path)] ?? "application/octet-stream";
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? "");
    const base = { ...headers, "content-type": type, "accept-ranges": "bytes" };
    if (range) {
      const start = Number(range[1]),
        end = Math.min(Number(range[2] || bytes.length - 1), bytes.length - 1);
      response.writeHead(206, {
        ...base,
        "content-range": `bytes ${start}-${end}/${bytes.length}`,
        "content-length": end - start + 1,
      });
      response.end(bytes.subarray(start, end + 1));
    } else
      response
        .writeHead(200, { ...base, "content-length": bytes.length })
        .end(request.method === "HEAD" ? undefined : bytes);
  } catch {
    response.writeHead(404, headers).end();
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
let browser;
let relay;
try {
  browser = await puppeteer.launch({
    headless: true,
    protocolTimeout: 300_000,
    executablePath: process.env.AUTORESEARCH_BROWSER_PATH ?? "/usr/bin/chromium",
  });
  const page = await browser.newPage();
  page.setDefaultTimeout(120_000);
  page.on("pageerror", (error) => {
    errors.push(error.message);
    console.error(error.message);
  });
  page.on("console", (message) => {
    if (message.type() === "error") console.error(message.text());
  });
  const sockets = [];
  const toolchainRequests = [];
  page.on("request", (request) => {
    const name = /\/toolchains\/([^/]+)\.(?:zip|tar\.gz)$/.exec(
      new URL(request.url()).pathname,
    )?.[1];
    if (name) toolchainRequests.push(name);
  });
  const session = await page.createCDPSession();
  await session.send("Network.enable");
  session.on("Network.webSocketCreated", ({ url }) => sockets.push(url));
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const setup = (relayPort = "") =>
    page.evaluate(async (relayPort) => {
      globalThis.SyntaxisUnkernelAssets = "/browser-unkernel-sdk";
      if (relayPort) {
        const meta = document.createElement("meta");
        meta.name = "syntaxis-dev-wisp-port";
        meta.content = relayPort;
        document.head.append(meta);
      }
      const root = await navigator.storage.getDirectory();
      globalThis.__SYNTAXIS_BROWSER_WORKSPACE_ROOT__ = await root.getDirectoryHandle("smoke", {
        create: true,
      });
      globalThis.changes = [];
      addEventListener("syntaxis-unkernel-changes", (event) =>
        changes.push(...event.detail.changes),
      );
    }, relayPort);
  await setup();
  const execute = (command) =>
    page.evaluate((command) => SyntaxisBrowserKernel.execute("smoke", command), command);
  console.log("Booting real Linux in a browser worker");
  assert.match((await execute("uname -s; uname -m")).stdout, /Linux\naarch64/);
  assert.match((await execute("git --version")).stdout, /^git version /);
  const help = await execute("syntaxis-help");
  assert.equal(help.exitCode, 0, JSON.stringify(help));
  assert.match(help.stdout, /^Syntaxis Browser terminal\n/);
  const offlineNetwork = await execute("syntaxis-require-network");
  assert.notEqual(offlineNetwork.exitCode, 0);
  assert.match(offlineNetwork.stderr, /configure a Wisp relay/);
  await assert.rejects(
    page.evaluate(() =>
      SyntaxisBrowserKernel.aiProviderAuth("smoke", "start", "openai-codex", "oauth"),
    ),
    /configure a Wisp relay in Settings → Wisp relay/,
  );
  const offlineCommit = await execute(
    "git init -q -b main offline-git && git -C offline-git -c user.name=Smoke -c user.email=smoke@example.invalid commit -q --allow-empty -m offline && git -C offline-git log -1 --format=%s",
  );
  assert.equal(offlineCommit.stdout, "offline\n", offlineCommit.stderr);
  assert.deepEqual(toolchainRequests, ["git"], "Cold boot downloads only Git");
  assert.notEqual(
    (await execute("apk info --exists nodejs || apk info --exists python3")).exitCode,
    0,
  );
  const node = await execute(
    "node -e 'console.log(JSON.stringify(process.argv.slice(1))); process.exit(23)' -- 'two words' '$(false)'; status=$?; readlink -f \"$(command -v node)\"; exit \"$status\"",
  );
  assert.equal(node.exitCode, 23, JSON.stringify(node));
  assert.equal(node.stdout, '["two words","$(false)"]\n/usr/bin/node\n');
  assert.match(node.stderr, /Installed Node\.js and npm\./);
  assert.deepEqual(toolchainRequests, ["git", "node"]);
  const nodeAgain = await execute("command -v node && node --version && npm --version");
  assert.equal(nodeAgain.exitCode, 0, JSON.stringify(nodeAgain));
  assert.match(nodeAgain.stdout, /^\/usr\/bin\/node\nv\d+\.\d+\.\d+\n\d+\.\d+\.\d+\n/);
  assert.equal(nodeAgain.stderr, "");
  const previewOrigin = `http://127.0.0.1:${previewServer.address().port}`;
  const previewSession = await page.evaluate(async (origin) => {
    const root = globalThis.__SYNTAXIS_BROWSER_WORKSPACE_ROOT__;
    const project = await root.getDirectoryHandle("preview-project", { create: true });
    const file = await project.getFileHandle("preview-server.cjs", { create: true });
    const writer = await file.createWritable();
    await writer.write(`const server = require("node:http").createServer((request, response) => {
      if (request.url === "/start") {
        response.writeHead(302, { Location: "/app" }).end();
      } else if (request.url === "/app.js") {
        response.writeHead(200, { "Content-Type": "text/javascript" }).end(\`
          document.querySelector("button").onclick = async () => {
            document.querySelector("output").textContent =
              await (await fetch("/echo", { method: "POST", body: "guest preview ok" })).text();
          };
        \`);
      } else if (request.url === "/echo") {
        request.pipe(response);
      } else if (request.url === "/app") {
        response.writeHead(200, { "Content-Type": "text/html", "Set-Cookie": "guest=blocked" })
          .end('<button>Check guest server</button><output></output><script type="module" src="/app.js"></script>');
      } else {
        response.writeHead(302, { Location: "/start" }).end();
      }
    });
    setTimeout(() => server.listen(5173, "127.0.0.1", () => console.log("guest-listening")), 12_000);`);
    await writer.close();
    const manifest = await project.getFileHandle("package.json", { create: true });
    const manifestWriter = await manifest.createWritable();
    await manifestWriter.write(JSON.stringify({ scripts: { dev: "node preview-server.cjs" } }));
    await manifestWriter.close();
    const api = SyntaxisBrowserKernel;
    await api.startGuestPreview("smoke", "npm --prefix preview-project run dev");
    const lease = await api.openGuestPreview("smoke", 5173, origin);
    let connectionError;
    try {
      await api.openGuestPreview("smoke", 5174, origin);
    } catch (error) {
      connectionError = error.message;
    }
    const runningAfterFailure = api.guestPreviewStatus("smoke").running;
    const frame = document.createElement("iframe");
    frame.dataset.guestPreview = lease.id;
    frame.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms");
    frame.src = lease.url;
    document.body.append(frame);
    return { id: lease.id, connectionError, runningAfterFailure };
  }, previewOrigin);
  assert.match(previewSession.connectionError, /127\.0\.0\.1:5174/);
  assert.match(
    previewSession.connectionError,
    /Recent start command output:[\s\S]*guest-listening/,
  );
  assert.equal(previewSession.runningAfterFailure, true);
  const previewFrame = await (
    await page.waitForSelector("iframe[data-guest-preview]")
  ).contentFrame();
  assert.ok(previewFrame, "The guest preview iframe must have a browsing context");
  await previewFrame.waitForSelector("button", { timeout: 10_000 });
  assert.equal(new URL(previewFrame.url()).pathname, "/app");
  assert.equal(
    await previewFrame.evaluate(() => {
      try {
        void parent.document;
        return false;
      } catch {
        return true;
      }
    }),
    true,
  );
  assert.equal(await previewFrame.evaluate(() => document.cookie), "");
  await previewFrame.waitForFunction(() => document.querySelector("button")?.onclick, {
    timeout: 10_000,
  });
  await previewFrame.click("button");
  await previewFrame.waitForFunction(
    () => document.querySelector("output").textContent === "guest preview ok",
    { timeout: 10_000 },
  );
  const stoppedPreview = await page.evaluate(async (id) => {
    const api = SyntaxisBrowserKernel;
    const status = await api.stopGuestPreview("smoke", "printf stopped > preview-stopped.txt");
    api.closeGuestPreview(id);
    document.querySelector("iframe[data-guest-preview]").remove();
    return status;
  }, previewSession.id);
  assert.equal(stoppedPreview.running, false);
  assert.equal((await execute("cat preview-stopped.txt")).stdout, "stopped");
  assert.equal(
    (
      await execute(`node -e '
    const server = require("node:net").createServer();
    server.once("error", () => process.exit(1));
    server.listen(5173, "127.0.0.1", () => server.close());
  '`)
    ).exitCode,
    0,
    "Stop must release the guest port",
  );
  const cancelledStartup = await page.evaluate(async (origin) => {
    const api = SyntaxisBrowserKernel;
    await api.startGuestPreview("smoke", "sleep 60");
    const pending = api.openGuestPreview("smoke", 5173, origin).catch((error) => error.message);
    await new Promise((resolve) => setTimeout(resolve, 250));
    await api.stopGuestPreview("smoke", "");
    return pending;
  }, previewOrigin);
  assert.match(cancelledStartup, /Preview startup was stopped/);
  console.log("Isolated guest preview passed slow startup, requests and stop cancellation");
  const dependencyFixture = await execute(`
    set -e
    mkdir -p "$HOME/smoke-tool" node_modules
    printf '{"name":"smoke-tool","version":"1.0.0","bin":{"smoke-tool":"cli.js"}}' > "$HOME/smoke-tool/package.json"
    printf '%s\n' '#!/usr/bin/env node' 'console.log("guest dependency executed");' > "$HOME/smoke-tool/cli.js"
    printf '{"name":"smoke","version":"1.0.0","scripts":{"dev":"smoke-tool"}}' > package.json
    printf 'host dependency' > node_modules/host-only
  `);
  assert.equal(dependencyFixture.exitCode, 0, JSON.stringify(dependencyFixture));
  const dependencyMount = await execute(`
    set -e
    npm install --offline --no-audit --no-fund --install-links "$HOME/smoke-tool"
    test -L node_modules/.bin/smoke-tool
    test ! -e node_modules/host-only
    npm run dev
  `);
  assert.equal(dependencyMount.exitCode, 0, JSON.stringify(dependencyMount));
  assert.match(dependencyMount.stdout, /guest dependency executed/);
  assert.equal(
    await page.evaluate(async () => {
      const hostModules =
        await __SYNTAXIS_BROWSER_WORKSPACE_ROOT__.getDirectoryHandle("node_modules");
      const marker = await hostModules.getFileHandle("host-only");
      return (await marker.getFile()).text();
    }),
    "host dependency",
  );
  const python = await execute(
    "python3 -c 'import sys; print(sys.argv[1])' 'two words' && pip3 --version",
  );
  assert.equal(python.exitCode, 0, JSON.stringify(python));
  assert.match(python.stdout, /^two words\npip /);
  assert.match(python.stderr, /Installed Python and pip\./);
  assert.deepEqual(toolchainRequests, ["git", "node", "python"]);
  // Package installation is an interactive-terminal workload; do not impose
  // the AI command tool's 120-second limit on a cold npm installation.
  const executeInTerminal = (command) =>
    page.evaluate(async (command) => {
      const api = SyntaxisBrowserKernel;
      const id = await api.connect("smoke");
      await api.send(id, { type: "hello", version: 2 });
      await api.receive(id);
      await api.send(id, {
        type: "create",
        size: { columns: 120, rows: 40, pixel_width: 0, pixel_height: 0 },
      });
      const { session } = await api.receive(id);
      await api.send(id, { type: "attach", session_id: session.id });
      await api.send(id, {
        type: "write",
        session_id: session.id,
        data: Array.from(
          new TextEncoder().encode(`${command}; printf '\\nSYNTAXIS_EXIT:%s\\n' "$?"\n`),
        ),
      });
      let stdout = "";
      try {
        while (true) {
          const message = await api.receive(id);
          if (message.type !== "output") continue;
          stdout = (stdout + new TextDecoder().decode(new Uint8Array(message.data))).slice(-65536);
          const exit = /\r?\nSYNTAXIS_EXIT:(\d+)\r?\n/.exec(stdout);
          if (exit) return { stdout, exitCode: Number(exit[1]) };
        }
      } finally {
        await api.send(id, { type: "close", session_id: session.id });
        api.disconnect(id);
      }
    }, command);
  const interactiveHelp = await executeInTerminal("help && command help");
  assert.equal(interactiveHelp.exitCode, 0, JSON.stringify(interactiveHelp));
  assert.match(interactiveHelp.stdout, /Syntaxis Browser terminal/);
  assert.match(interactiveHelp.stdout, /Built-in commands/);
  console.log("Installing and running the real Pi CLI without guest networking");
  const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const piVersion = manifest.devDependencies["@earendil-works/pi-coding-agent"];
  const pi = await executeInTerminal('pi --version && readlink -f "$(command -v pi)"');
  assert.equal(pi.exitCode, 0, JSON.stringify(pi));
  assert.ok(pi.stdout.includes(piVersion), JSON.stringify(pi));
  assert.match(
    pi.stdout,
    /\/home\/user\/\.local\/share\/syntaxis-pi\/versions\/[^/]+\/lib\/node_modules\//,
  );
  assert.match(pi.stdout, /Installed Pi\./);
  const installedPi = await execute("pi --version");
  assert.equal(installedPi.exitCode, 0, JSON.stringify(installedPi));
  assert.equal(installedPi.stdout.trim(), piVersion);
  assert.equal(installedPi.stderr, "");
  const interactivePi = await executeInTerminal(
    "PI_STARTUP_BENCHMARK=1 timeout 45 pi --offline --no-session --no-extensions --no-skills --no-prompt-templates",
  );
  assert.equal(interactivePi.exitCode, 0, JSON.stringify(interactivePi));
  assert.ok(interactivePi.stdout.includes(`v${piVersion}`), JSON.stringify(interactivePi));
  const rpc = await execute(`PI_SKIP_VERSION_CHECK=1 PI_OFFLINE=1 node --input-type=module - <<'JS'
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
const child = spawn("pi", ["--mode", "rpc", "--no-session", "--no-extensions", "--no-skills", "--no-prompt-templates"]);
child.stderr.pipe(process.stderr);
const lines = createInterface({ input: child.stdout });
const timeout = setTimeout(() => {
process.exitCode = 1;
child.kill();
}, 20_000);
lines.on("line", (line) => {
const message = JSON.parse(line);
if (message.id !== "smoke") return;
console.log(line);
clearTimeout(timeout);
child.kill();
});
child.stdin.write('{"id":"smoke","type":"get_state"}\\n');
JS`);
  assert.equal(rpc.exitCode, 0, JSON.stringify(rpc));
  assert.equal(JSON.parse(rpc.stdout).success, true);
  assert.deepEqual(toolchainRequests, ["git", "node", "python", "pi"]);
  assert.equal(
    await page.evaluate(async () => {
      for await (const name of (await navigator.storage.getDirectory()).keys())
        if (name === "kwdisk") return true;
      return false;
    }),
    false,
    "Guest backing disks must not appear in workspace files or ZIP exports",
  );
  assert.equal(
    (await execute("printf 'hello 世界' > 'unicode.txt'; mkdir empty; cat unicode.txt")).stdout,
    "hello 世界",
  );
  assert.equal(
    await page.evaluate(async () =>
      (
        await (await __SYNTAXIS_BROWSER_WORKSPACE_ROOT__.getFileHandle("unicode.txt")).getFile()
      ).text(),
    ),
    "hello 世界",
  );
  await page.evaluate(async () => {
    const handle = await __SYNTAXIS_BROWSER_WORKSPACE_ROOT__.getFileHandle("editor.txt", {
      create: true,
    });
    const writer = await handle.createWritable();
    await writer.write("from editor");
    await writer.close();
  });
  // The 9p client caches metadata for up to one second; a new name is immediate.
  assert.equal((await execute("cat editor.txt")).stdout, "from editor");
  assert.equal(
    (
      await execute(
        "mv unicode.txt moved.txt; cat moved.txt; rm moved.txt; printf saved > /home/user/persistent-smoke",
      )
    ).exitCode,
    0,
  );
  assert.ok(
    (await page.evaluate(() => changes)).some(
      (change) => change.path === "moved.txt" && change.kind === "deleted",
    ),
  );
  assert.notEqual((await execute("ln -s editor.txt link.txt")).exitCode, 0);
  assert.equal(
    (await execute("printf '#!/bin/sh\necho executable\\n' > run.sh; chmod +x run.sh; ./run.sh"))
      .stdout,
    "executable\n",
  );
  console.log(
    "Live editor/guest files, changes, rename, permissions and explicit link failure passed",
  );
  const interactive = await page.evaluate(async () => {
    const api = SyntaxisBrowserKernel;
    const id = await api.connect("smoke");
    await api.send(id, { type: "hello", version: 2 });
    await api.receive(id);
    await api.send(id, {
      type: "create",
      size: { columns: 90, rows: 30, pixel_width: 0, pixel_height: 0 },
    });
    const created = await api.receive(id);
    await api.send(id, { type: "attach", session_id: created.session.id });
    await api.send(id, {
      type: "write",
      session_id: created.session.id,
      data: Array.from(new TextEncoder().encode("printf 'interactive-ok\\n'\n")),
    });
    let output = "";
    while (!output.includes("interactive-ok\r\n")) {
      const message = await api.receive(id);
      if (message.type === "output")
        output += new TextDecoder().decode(new Uint8Array(message.data));
    }
    api.disconnect(id);
    const next = await api.connect("smoke");
    await api.send(next, { type: "hello", version: 2 });
    await api.receive(next);
    await api.send(next, { type: "list" });
    const sessions = await api.receive(next);
    await api.send(next, { type: "close_all" });
    api.disconnect(next);
    return { output, count: sessions.sessions.length };
  });
  assert.equal(interactive.count, 1);
  console.log("Interactive PTY, reconnect and session lifecycle passed");
  const cancelled = execute("printf retained > cancelled.txt; sleep 30");
  await page.waitForFunction(async () => {
    try {
      return (
        (await (
          await (await __SYNTAXIS_BROWSER_WORKSPACE_ROOT__.getFileHandle("cancelled.txt")).getFile()
        ).text()) === "retained"
      );
    } catch {
      return false;
    }
  });
  await page.evaluate(() => SyntaxisBrowserKernel.cancel());
  assert.equal((await cancelled).exitCode, 130);
  assert.equal((await execute("cat cancelled.txt")).stdout, "retained");
  // Force disk flush before reload; browser shutdown is not an fsync guarantee.
  await execute("sync");
  await page.reload();
  await setup();
  assert.equal((await execute("cat /home/user/persistent-smoke")).stdout, "saved");
  assert.equal((await execute("cat editor.txt")).stdout, "from editor");
  const persistedDependency = await execute("test -L node_modules/.bin/smoke-tool && npm run dev");
  assert.equal(persistedDependency.exitCode, 0, JSON.stringify(persistedDependency));
  assert.match(persistedDependency.stdout, /guest dependency executed/);
  const persistentTools = await execute(
    "git --version && node --version && python3 --version && pi --version && syntaxis-install node",
  );
  assert.equal(persistentTools.exitCode, 0, JSON.stringify(persistentTools));
  assert.match(persistentTools.stdout, /Node\.js and npm toolchain is already installed\./);
  assert.ok(persistentTools.stdout.includes(piVersion));
  assert.deepEqual(
    toolchainRequests,
    ["git", "node", "python", "pi"],
    "Installed tools survive reload",
  );
  const second = await browser.newPage();
  await second.goto(page.url());
  const locked = await second.evaluate(async () => {
    SyntaxisUnkernelAssets = "/browser-unkernel-sdk";
    __SYNTAXIS_BROWSER_WORKSPACE_ROOT__ = await (
      await navigator.storage.getDirectory()
    ).getDirectoryHandle("smoke");
    try {
      await SyntaxisBrowserKernel.execute("smoke", "true");
      return "unexpected success";
    } catch (error) {
      return error.message;
    }
  });
  assert.match(locked, /another tab/);
  await second.close();
  await page.evaluate(async () => {
    globalThis.originalRoot = __SYNTAXIS_BROWSER_WORKSPACE_ROOT__;
    __SYNTAXIS_BROWSER_WORKSPACE_ROOT__ = await (
      await navigator.storage.getDirectory()
    ).getDirectoryHandle("other", { create: true });
    dispatchEvent(new Event("syntaxis-workspace-root-changed"));
  });
  assert.equal(
    (await execute("test ! -e /home/user/persistent-smoke; printf other > other.txt")).exitCode,
    0,
  );
  await page.evaluate(() => {
    __SYNTAXIS_BROWSER_WORKSPACE_ROOT__ = originalRoot;
    dispatchEvent(new Event("syntaxis-workspace-root-changed"));
  });
  assert.equal(
    (await execute("cat /home/user/persistent-smoke; test ! -e other.txt")).stdout,
    "saved",
  );
  console.log("Folder switching and cross-tab disk ownership passed");
  assert.deepEqual(sockets, [], "Default execution must not open an external relay");
  assert.deepEqual(errors, []);
  console.log(
    "Cancellation, retained writes, persistent Linux disk and no hidden networking passed",
  );
  if (process.env.UNKERNEL_NETWORK_SMOKE === "1") {
    relay = createWispRelay(new Set([new URL(page.url()).origin]));
    const upgradedPaths = [];
    relay.on("upgrade", (request) => upgradedPaths.push(request.url));
    await new Promise((resolve) => relay.listen(0, "127.0.0.1", resolve));
    const relayPort = String(relay.address().port);
    const defaultRelay = `ws://127.0.0.1:${relayPort}/wisp/`;
    await page.reload();
    await setup(relayPort);
    assert.deepEqual(await page.evaluate(() => SyntaxisBrowserKernel.networkSettings()), {
      relay: "",
      demo: defaultRelay,
    });
    assert.equal(
      await page.evaluate(async () => (await SyntaxisBrowserKernel.status("smoke")).network),
      defaultRelay,
    );
    console.log(
      "Installing an Alpine package and a language server through the default Wisp relay",
    );
    const installed = await executeInTerminal(
      "sudo apk add jq && jq --version && sudo npm install --prefix /usr/local -g --maxsockets=4 --ignore-scripts vscode-langservers-extracted@4.10.0",
    );
    assert.equal(installed.exitCode, 0, JSON.stringify(installed));
    const codexMethod = await page.evaluate(async () => {
      const api = SyntaxisBrowserKernel;
      const flow = await api.aiProviderAuth("smoke", "start", "openai-codex", "oauth");
      try {
        const deadline = Date.now() + 90_000;
        while (Date.now() < deadline) {
          const state = await api.aiProviderAuth("smoke", "status", flow.id);
          if (state.error) throw new Error(state.error);
          if (state.prompt) return state.prompt.options.map(({ id }) => id);
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
        throw new Error("Pi did not show Codex sign-in methods.");
      } finally {
        await api.aiProviderAuth("smoke", "cancel", flow.id);
      }
    });
    assert.ok(codexMethod.includes("device_code"));
    const native = await execute(
      'git init -b main native; cd native; git config user.name Smoke; git config user.email smoke@example.invalid; printf tracked > tracked.txt; git add tracked.txt; git commit -m initial; git status --porcelain; node --max-old-space-size=128 -e \'require("fs").writeFileSync("node.txt","native-node")\'',
    );
    assert.equal(native.exitCode, 0, JSON.stringify(native));
    assert.equal(
      await page.evaluate(async () =>
        (
          await (
            await (
              await __SYNTAXIS_BROWSER_WORKSPACE_ROOT__.getDirectoryHandle("native")
            ).getFileHandle("node.txt")
          ).getFile()
        ).text(),
      ),
      "native-node",
    );
    const clone = await execute(
      "git clone --depth 1 https://github.com/katawaredev/syntaxis.git cloned; test -f cloned/Cargo.toml",
    );
    assert.equal(clone.exitCode, 0, JSON.stringify(clone));
    const languageServer = await page.evaluate(async () => {
      const config = await SyntaxisBrowserKernel.languageService("smoke", {
        id: "vscode-json-language-server",
        executable: "vscode-json-language-server",
        args: ["--stdio"],
      });
      const connection = await SyntaxisEditorTransports.get(config.endpoint)();
      const response = new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("JSON language server did not initialize")),
          20_000,
        );
        connection.transport.subscribe((message) => {
          const value = JSON.parse(message);
          if (value.id === 1) {
            clearTimeout(timer);
            resolve(value);
          }
        });
      });
      connection.transport.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { processId: null, rootUri: "file:///workspace/", capabilities: {} },
        }),
      );
      const result = await response;
      connection.socket.close();
      return result;
    });
    assert.ok(
      languageServer.result.capabilities.textDocumentSync !== undefined,
      JSON.stringify(languageServer),
    );
    // The Linux worker owns the relay socket. The page's DevTools session only
    // sees sockets from the main frame, so count upgrades on the relay itself.
    assert.ok(upgradedPaths.length > 0);
    assert.ok(upgradedPaths.every((path) => path === "/wisp/"));
    assert.ok(sockets.every((url) => url === defaultRelay));
    assert.deepEqual(errors, []);
    console.log(
      "Native Git commit, Node file access, cloning Syntaxis and real JSON language server initialization passed",
    );
  }
} finally {
  await browser?.close();
  if (relay) await new Promise((resolve) => relay.close(resolve));
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => previewServer.close(resolve));
}
