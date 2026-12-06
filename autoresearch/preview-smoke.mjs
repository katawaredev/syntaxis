import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { constants } from "node:fs";
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import puppeteer from "puppeteer-core";

const binary = resolve(import.meta.dirname, "../target/dx/syntaxis-server/debug/web/server");
const browserCommand = process.env.AUTORESEARCH_BROWSER_PATH ?? "chromium";
const executablePath = browserCommand.includes("/")
  ? resolve(browserCommand)
  : execFileSync("which", [browserCommand], { encoding: "utf8" }).trim();
const loopback = "127.0.0.1";
const workspaceId = "preview-smoke-00000000-0000-0000-0000-000000000001";
const workspaceSlug = "preview-smoke";
const counterPage = `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>Preview counter</title></head>
  <body><button id="counter" type="button">0</button></body>
</html>`;
const counterScript = `const counter = document.querySelector("#counter");
counter.addEventListener("click", () => { counter.textContent = "1"; });`;

async function listen(server, port = 0) {
  await once(server.listen(port, loopback), "listening");
  return server.address().port;
}

function close(server) {
  return new Promise((done) => server.close(done));
}

function serveCounter(interactive) {
  return createServer((request, response) => {
    if (request.url === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(
        interactive
          ? counterPage.replace("</head>", '<script defer src="/counter.js"></script></head>')
          : counterPage,
      );
    } else if (interactive && request.url === "/counter.js") {
      response.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
      response.end(counterScript);
    } else {
      response.writeHead(404).end();
    }
  });
}

async function provision(data, workspace, port) {
  await mkdir(data);
  const record = {
    id: workspaceId,
    slug: workspaceSlug,
    name: "Preview smoke",
    root: workspace,
    icon: { kind: "symbol", name: "folder" },
    registered_at_unix_ms: 0,
    last_opened_unix_ms: 0,
    last_section: "preview",
  };
  await Promise.all([
    writeFile(join(data, "workspaces.json"), JSON.stringify({ version: 1, workspaces: [record] })),
    writeFile(
      join(workspace, "package.json"),
      JSON.stringify({ name: "syntaxis-server-smoke", scripts: { smoke: "printf ok" } }),
    ),
    writeFile(
      join(data, "preview-targets.json"),
      JSON.stringify({ workspaces: { [workspaceId]: { target: { kind: "loopback", port } } } }),
    ),
  ]);
}

async function startServer(origin, port, data, workspace) {
  const child = spawn(binary, {
    cwd: dirname(data),
    env: {
      ...process.env,
      IP: loopback,
      PORT: String(port),
      DIOXUS_PUBLIC_PATH: join(dirname(binary), "public"),
      SYNTAXIS_AUTH_DISABLED: "true",
      SYNTAXIS_DATA_DIR: data,
      SYNTAXIS_PROJECTS_ROOT: workspace,
      SYNTAXIS_WORKSPACE_ROOTS: workspace,
      SYNTAXIS_PREVIEW_ORIGIN: "",
    },
    stdio: ["ignore", "inherit", "inherit"],
  });
  const exited = once(child, "exit");
  const wait = new AbortController();
  try {
    await Promise.race([
      exited.then(([code, signal]) => {
        throw new Error(`Syntaxis server exited before startup (${signal ?? code}).`);
      }),
      waitForServer(origin, wait.signal),
    ]);
  } catch (error) {
    child.kill();
    await exited.catch(() => {});
    throw error;
  } finally {
    wait.abort();
  }
  return async () => {
    child.kill();
    await exited;
  };
}

async function waitForServer(origin, signal) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const response = await fetch(`${origin}/health`, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(1000)]),
    }).catch(() => null);
    await response?.body?.cancel();
    if (response?.status === 204) return;
    await delay(100, undefined, { signal });
  }
  throw new Error(`Syntaxis server did not become ready at ${origin}.`);
}

async function checkPreview(browser, origin, decoyPort, appPort) {
  const page = await browser.newPage();
  await page.goto(`${origin}/workspaces/${workspaceSlug}/preview`, {
    waitUntil: "domcontentloaded",
  });

  const iframe = await page.waitForSelector('iframe[title="Application preview"]');
  const frame = await iframe.contentFrame();
  assert.ok(frame, "The server preview iframe must have a browsing context.");
  await frame.waitForFunction(
    () =>
      document.readyState === "complete" && document.querySelector("#counter")?.textContent === "0",
  );
  await frame.click("#counter");
  assert.equal(
    await frame.$eval("#counter", (button) => button.textContent),
    "1",
    "Clicking the rendered counter must run client code in the preview iframe.",
  );

  await page.locator('button[aria-label="Preview settings"]').click();
  await page.waitForFunction(
    (ports) =>
      ports.every((port) =>
        document.querySelector(`#preview-detected-ports option[value="${port}"]`),
      ),
    {},
    [decoyPort, appPort],
  );
  await page.goto(`${origin}/workspaces/${workspaceSlug}/terminal`, {
    waitUntil: "domcontentloaded",
  });
  await page.waitForSelector('button[aria-label="Run command"]');
  await page.click('button[aria-label="Run command"]');
  await page.waitForFunction(() =>
    [...document.querySelectorAll(".syntaxis-menu-content [role=option]")].some((entry) =>
      entry.textContent.includes("npm run smoke"),
    ),
  );
}

assert.equal(
  process.platform,
  "linux",
  "The preview smoke test requires Linux listener discovery.",
);
await access(binary, constants.X_OK).catch((error) => {
  throw new Error(`Build the debug server with \`just build web debug\` first.`, { cause: error });
});

const previousDirectory = process.cwd();
const temporaryDirectory = await mkdtemp(join(await realpath(tmpdir()), "syntaxis-preview-smoke-"));
const workspace = join(temporaryDirectory, "workspace");
const data = join(temporaryDirectory, "data");
const decoy = serveCounter(false);
const app = serveCounter(true);
let stopServer;
let browser;
try {
  await mkdir(workspace);
  // Discovery attributes listeners to processes whose working directory is in the workspace.
  process.chdir(workspace);
  const decoyPort = await listen(decoy);
  let appPort;
  // Keep the HTML-only listener first in both startup order and port order.
  for (let port = decoyPort + 1; port <= 65_535; port += 1) {
    try {
      appPort = await listen(app, port);
      break;
    } catch (error) {
      if (error.code !== "EADDRINUSE") throw error;
    }
  }
  assert.ok(appPort, "Could not bind the application port above the HTML-only listener.");
  await provision(data, workspace, appPort);

  const reservation = createServer();
  const syntaxisPort = await listen(reservation);
  await close(reservation);
  const origin = `http://${loopback}:${syntaxisPort}`;
  stopServer = await startServer(origin, syntaxisPort, data, workspace);
  browser = await puppeteer.launch({ headless: true, executablePath });
  await checkPreview(browser, origin, decoyPort, appPort);
  console.log(
    "Server preview used the configured listener, and Terminal listed the project script.",
  );
} finally {
  try {
    await browser?.close();
  } finally {
    try {
      await stopServer?.();
    } finally {
      await Promise.all([close(decoy), close(app)]);
      process.chdir(previousDirectory);
      await rm(temporaryDirectory, { recursive: true, force: true });
    }
  }
}
