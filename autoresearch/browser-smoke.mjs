#!/usr/bin/env node

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";

import { strToU8, zipSync } from "fflate";
import puppeteer from "puppeteer-core";

let staticServer;
let baseUrl = process.env.BROWSER_URL ?? "http://127.0.0.1:4174";
if (process.env.BROWSER_DIST) {
  const deployment = JSON.parse(
    await readFile(new URL("../apps/browser/vercel.json", import.meta.url), "utf8"),
  );
  const browserPolicy = deployment.headers[0].headers.find(
    ({ key }) => key.toLowerCase() === "content-security-policy",
  ).value;
  const root = resolve(process.env.BROWSER_DIST);
  staticServer = createServer(async (request, response) => {
    try {
      const pathname = decodeURIComponent(new URL(request.url ?? "/", "http://browser").pathname);
      let path = resolve(root, `.${pathname}`);
      if (path !== root && !path.startsWith(`${root}${sep}`)) {
        response.writeHead(403).end("Forbidden");
        return;
      }
      const details = await stat(path).catch(() => undefined);
      if (details?.isDirectory()) path = resolve(path, "index.html");
      if (!details || details.isDirectory()) {
        const candidate = await stat(path).catch(() => undefined);
        if (!candidate?.isFile()) path = resolve(root, "index.html");
      }
      const content = await readFile(path);
      const headers = {
        "content-type": contentType(path),
        "cache-control": "no-store",
        "cross-origin-opener-policy": "same-origin",
        "cross-origin-embedder-policy": "require-corp",
        "content-security-policy": browserPolicy,
        "accept-ranges": "bytes",
      };
      const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? "");
      if (range) {
        const start = Number(range[1]);
        const end = Math.min(Number(range[2] || content.length - 1), content.length - 1);
        response.writeHead(206, {
          ...headers,
          "content-range": `bytes ${start}-${end}/${content.length}`,
          "content-length": end - start + 1,
        });
        response.end(content.subarray(start, end + 1));
      } else {
        response.writeHead(200, { ...headers, "content-length": content.length });
        response.end(request.method === "HEAD" ? undefined : content);
      }
    } catch (error) {
      response.writeHead(500).end(String(error));
    }
  });
  await new Promise((accept, reject) => {
    staticServer.once("error", reject);
    staticServer.listen(0, "127.0.0.1", accept);
  });
  const address = staticServer.address();
  if (!address || typeof address === "string")
    throw new Error("Could not start browser smoke server.");
  baseUrl = `http://127.0.0.1:${address.port}`;
}
const browserCommand = process.env.AUTORESEARCH_BROWSER_PATH ?? "chromium";
const executablePath = browserCommand.includes("/")
  ? browserCommand
  : execFileSync("which", [browserCommand], { encoding: "utf8" }).trim();
const browser = await puppeteer.launch({ headless: true, executablePath });
const page = await browser.newPage();
const browserErrors = [];
const serverRequests = [];
const previewNetworkRequests = [];
const previewPolicyBlocks = [];
const fixtureDirectory = await mkdtemp(join(tmpdir(), "syntaxis-browser-smoke-"));
const archivePath = join(fixtureDirectory, "workspace.zip");
await writeFile(
  archivePath,
  zipSync({
    "README.md": strToU8("# Browser workspace\n"),
    "favicon.svg": strToU8(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="red"/></svg>',
    ),
    "package.json": strToU8(
      JSON.stringify({
        name: "syntaxis-browser-smoke",
        scripts: { smoke: "printf 'project-command-ran\\n'", dev: "node preview-server.cjs" },
      }),
    ),
    "index.html": strToU8(
      '<!doctype html><main id="preview-smoke" style="color: rgb(12, 34, 56)">Preview smoke</main><img src="https://preview.invalid/pixel.png">',
    ),
    "preview-server.cjs": strToU8(`require("node:http").createServer((request, response) => {
      if (request.url === "/ping") {
        response.writeHead(204).end();
        return;
      }
      response.writeHead(200, { "Content-Type": "text/html" });
      response.end(\`<button onclick="fetch('/ping').then(result => {
        if (result.ok) this.textContent = Number(this.textContent) + 1;
      })">0</button>\`);
    }).listen(5173, "127.0.0.1", () => console.log("preview-listening"));`),
  }),
);

page.on("console", (message) => {
  if (message.type() !== "error") return;
  // A static debug distribution has no Dioxus development WebSocket. Release
  // assets omit it; keep application/guest transport failures visible below.
  if (
    process.env.BROWSER_DIST &&
    message.text().includes("WebSocket connection to") &&
    message.text().includes("/_dioxus?")
  )
    return;
  if (
    message.text().includes("preview.invalid") &&
    message.text().includes("Content Security Policy")
  ) {
    previewPolicyBlocks.push(message.text());
  } else {
    browserErrors.push(message.text());
  }
});
page.on("pageerror", (error) => browserErrors.push(error.message));
await page.setRequestInterception(true);
page.on("request", async (request) => {
  const url = new URL(request.url());
  if (url.origin === new URL(baseUrl).origin && url.pathname.startsWith("/api/")) {
    serverRequests.push(`${request.method()} ${url.pathname}`);
  }
  if (url.hostname === "preview.invalid") {
    previewNetworkRequests.push(`${request.method()} ${url.pathname}`);
    await request.respond({ status: 204 });
    return;
  }
  await request.continue();
});

async function open(path, ready) {
  await page.goto(new URL(path, baseUrl), { waitUntil: "networkidle0", timeout: 120_000 });
  await page.waitForSelector(ready, { timeout: 30_000 });
  const body = await page.$eval("body", (element) => element.innerText);
  if (/panicked at|application error|unreachable executed/i.test(body)) {
    throw new Error(`Browser route ${path} rendered an application failure.`);
  }
}

let stage = "home";
try {
  stage = "project destination without a writable picker";
  const pickerOverride = await page.evaluateOnNewDocument(() => {
    Object.defineProperty(window, "showDirectoryPicker", { value: undefined });
  });
  await open("/new-project", "#new-project-choose-archive");
  assert.equal(await page.$("#new-project-choose-folder"), null);
  assert.equal(
    await page.$eval("#new-project-destination-name", (value) => value.textContent),
    "Browser storage",
  );
  await page.waitForSelector("#new-project-templates");
  await open("/clone-project", "#git-clone-choose-folder");
  if (!(await page.$eval("#git-clone-choose-folder", (picker) => picker.disabled))) {
    throw new Error("The Git clone dialog offered device storage without a writable picker.");
  }
  assert.equal(await page.$('[role="dialog"] input[name="workspace-archive"]'), null);
  await page.removeScriptToEvaluateOnNewDocument(pickerOverride.identifier);

  await open("/", "section[aria-labelledby='recent-title']");
  const homeActions = await page.$$eval("#home-workspace-actions button[aria-label]", (buttons) =>
    buttons.map((button) => button.getAttribute("aria-label")),
  );
  assert.deepEqual(homeActions, ["Open Workspace", "Open Git URL", "New Project"]);
  assert.equal(await page.$('input[name="workspace-archive"]'), null);
  await page.waitForFunction(
    () =>
      document.querySelector('button[aria-label="New Project"] small')?.textContent ===
      "Scaffold a new project",
  );
  stage = "browser project creation, duplicate protection, and reopen";
  await clickButton(page, "New Project");
  await page.waitForSelector("#new-project-choose-folder");
  assert.equal(await page.$("#new-project-choose-archive"), null);
  const templateAvailability = await page.$$eval("#new-project-templates button", (buttons) =>
    Object.fromEntries(
      buttons.map((button) => [button.querySelector("strong")?.textContent, !button.disabled]),
    ),
  );
  for (const name of [
    "shadcn/ui",
    "SolidStart",
    "TanStack Start",
    "React Router",
    "Dioxus",
    "Tauri",
    ".NET Console",
    "Blazor",
    "ASP.NET Core API",
    ".NET Aspire",
    "Vite+",
  ]) {
    assert.equal(templateAvailability[name], true, `${name} should be available in the browser.`);
  }
  await page.evaluate(async () => {
    const storage = await navigator.storage.getDirectory();
    const parent = await storage.getDirectoryHandle("Smoke Parent", { create: true });
    window.showDirectoryPicker = async ({ mode }) => {
      if (mode !== "readwrite") throw new Error("The project picker must request write access.");
      return parent;
    };
  });
  await page.click("#new-project-choose-folder");
  await page.waitForFunction(
    () => document.querySelector("#new-project-destination-name")?.textContent === "Smoke Parent",
  );
  await clickButton(page, "Use browser storage");
  await page.waitForFunction(
    () =>
      document.querySelector("#new-project-destination-name")?.textContent === "Browser storage",
  );
  await setInputValue(page, "#new-project-path", "Smoke Project");
  await clickButton(page, "Create project");
  await page.waitForFunction(() => document.body.innerText.includes("Empty project created"));
  await clickButton(page, "Open project");
  await page.waitForSelector("#workspace-main-content");
  const projectPath = new URL(page.url()).pathname;
  if (!/^\/workspaces\/browser-project-[a-f\d-]+\/files$/.test(projectPath)) {
    throw new Error(`New project lacked a stable browser project URL: ${projectPath}`);
  }
  await open(projectPath, "#workspace-main-content");
  const isProjectRoot = await page.evaluate(async () => {
    const storage = await navigator.storage.getDirectory();
    const projects = await storage.getDirectoryHandle(".syntaxis-projects");
    const child = await projects.getDirectoryHandle("Smoke Project");
    return child.isSameEntry(globalThis.__SYNTAXIS_BROWSER_WORKSPACE_ROOT__);
  });
  if (!isProjectRoot) throw new Error("Reload did not restore the new project's child handle.");
  await open("/", "section[aria-labelledby='recent-title']");
  await page.waitForFunction(
    (path) =>
      [...document.querySelectorAll("section[aria-labelledby='recent-title'] a")].some(
        (link) => new URL(link.href).pathname === path,
      ),
    {},
    projectPath,
  );
  await clickButton(page, "New Project");
  await page.waitForSelector("#new-project-path");
  await setInputValue(page, "#new-project-path", "Smoke Project");
  await clickButton(page, "Create project");
  await page.waitForFunction(() =>
    document.body.innerText.includes("already exists. Choose another name."),
  );
  await clickButton(page, "Cancel");

  stage = "opened folder recents and safe removal";
  const openFolderPicker = await page.evaluateOnNewDocument(() => {
    window.showDirectoryPicker = async ({ mode }) => {
      if (mode !== "readwrite") throw new Error("Opening a project must request write access.");
      const storage = await navigator.storage.getDirectory();
      const directory = await storage.getDirectoryHandle("Smoke Local Folder", { create: true });
      const file = await directory.getFileHandle("kept.txt", { create: true });
      const stream = await file.createWritable();
      await stream.write("Folder contents");
      await stream.close();
      return directory;
    };
  });
  await open("/", "#home-workspace-actions");
  await clickButton(page, "Open Workspace");
  await page.waitForSelector("#saved-workspaces-title");
  await clickButton(page, "Open folder…");
  await page.waitForSelector("#workspace-main-content");
  const folderPath = new URL(page.url()).pathname;
  assert.match(folderPath, /^\/workspaces\/browser-project-[a-f\d-]+\/files$/);
  await open("/", "#home-workspace-actions");
  const folderActionSelector = 'summary[aria-label="Project actions for Smoke Local Folder"]';
  await page.waitForSelector(folderActionSelector);
  await clickButton(page, "Open Workspace");
  await page.waitForSelector("#saved-workspaces-title");
  await clickButton(page, "Open folder…");
  await page.waitForSelector("#workspace-main-content");
  assert.equal(
    new URL(page.url()).pathname,
    folderPath,
    "Picking a folder again should reuse its project.",
  );
  await open("/", folderActionSelector);
  await page.focus(folderActionSelector);
  await page.keyboard.press("Enter");
  assert.deepEqual(
    await page.$$eval("details[open] button", (buttons) =>
      buttons.map((button) => button.textContent.trim()),
    ),
    ["Delete…"],
  );
  await clickButton(page, "Delete…", "details[open] button");
  await page.waitForSelector('#remove-workspace-files[aria-checked="false"]');
  await clickButton(page, "Remove workspace");
  await page.waitForSelector(folderActionSelector, { hidden: true });
  await open("/", "#home-workspace-actions");
  await page.waitForFunction(() => !document.body.innerText.includes("Loading workspaces"));
  assert.equal(await page.$(folderActionSelector), null);
  await clickButton(page, "Open Workspace");
  const savedWorkspace = 'button[name="saved-workspace"]';
  await page.waitForSelector(savedWorkspace);
  assert.deepEqual(
    await page.$$eval(savedWorkspace, (buttons) =>
      buttons.map((button) => [button.value, button.textContent.trim()]),
    ),
    [[folderPath.split("/")[2], "Smoke Local Folder"]],
  );
  await page.focus(savedWorkspace);
  await page.keyboard.press("Space");
  await page.waitForSelector(`${savedWorkspace}[aria-pressed="true"]`);
  await clickButton(page, "Open workspace", '[role="dialog"] button');
  await page.waitForSelector("#workspace-main-content");
  assert.equal(new URL(page.url()).pathname, folderPath);
  assert.equal(
    await page.evaluate(async () => {
      const file = await globalThis.__SYNTAXIS_BROWSER_WORKSPACE_ROOT__.getFileHandle("kept.txt");
      return (await file.getFile()).text();
    }),
    "Folder contents",
  );
  await open("/", folderActionSelector);
  await page.click(folderActionSelector);
  await clickButton(page, "Delete…", "details[open] button");
  await confirmFileDeletion(page);
  await page.evaluate(() => {
    const requestPermission = FileSystemHandle.prototype.requestPermission;
    FileSystemHandle.prototype.requestPermission = function (options) {
      if (this.name === "Smoke Local Folder") return Promise.resolve("denied");
      return requestPermission.call(this, options);
    };
    globalThis.restoreSmokeFolderPermission = () => {
      FileSystemHandle.prototype.requestPermission = requestPermission;
    };
  });
  await clickButton(page, "Delete files and remove");
  await page.waitForFunction(() =>
    document.querySelector('[role="dialog"] [role="alert"]')?.textContent.includes("write access"),
  );
  assert.equal(
    await page.evaluate(async () => {
      const storage = await navigator.storage.getDirectory();
      const directory = await storage.getDirectoryHandle("Smoke Local Folder");
      const file = await directory.getFileHandle("kept.txt");
      return (await file.getFile()).text();
    }),
    "Folder contents",
  );
  await page.evaluate(() => globalThis.restoreSmokeFolderPermission());
  await clickButton(page, "Delete files and remove");
  await page.waitForSelector(folderActionSelector, { hidden: true });
  assert.equal(
    await page.evaluate(async () => {
      const storage = await navigator.storage.getDirectory();
      const names = [];
      for await (const name of storage.keys()) names.push(name);
      return names.includes("Smoke Local Folder");
    }),
    false,
  );
  await page.removeScriptToEvaluateOnNewDocument(openFolderPicker.identifier);

  stage = "private Git project deletion";
  await page.evaluate(async () => {
    const storage = await navigator.storage.getDirectory();
    const repositories = await storage.getDirectoryHandle(".syntaxis-repositories", {
      create: true,
    });
    const clone = await repositories.getDirectoryHandle("smoke-clone", { create: true });
    const git = await clone.getDirectoryHandle(".git", { create: true });
    await git.getFileHandle("syntaxis-complete", { create: true });
  });
  const cloneActions = 'summary[aria-label="Project actions for smoke-clone"]';
  await open("/", cloneActions);
  await page.click(cloneActions);
  await clickButton(page, "Delete…", "details[open] button");
  await confirmFileDeletion(page);
  await clickButton(page, "Delete files and remove");
  await page.waitForSelector(cloneActions, { hidden: true });
  assert.equal(
    await page.evaluate(async () => {
      const storage = await navigator.storage.getDirectory();
      const repositories = await storage.getDirectoryHandle(".syntaxis-repositories");
      return (await repositories.keys().next()).done;
    }),
    true,
  );

  stage = "saved browser project and archive import without a folder picker";
  const privateActions = 'summary[aria-label="Project actions for Smoke Project"]';
  await open("/", privateActions);
  await page.click(privateActions);
  await clickButton(page, "Delete…", "details[open] button");
  await page.waitForSelector('[role="dialog"]');
  await clickButton(page, "Remove workspace");
  await page.waitForSelector(privateActions, { hidden: true });
  const noFolderPicker = await page.evaluateOnNewDocument(() => {
    Object.defineProperty(window, "showDirectoryPicker", { value: undefined });
  });
  await open("/", "#home-workspace-actions");
  const fallbackActions = await page.$$eval("#home-workspace-actions [aria-label]", (actions) =>
    actions.map((action) => action.getAttribute("aria-label")),
  );
  assert.deepEqual(fallbackActions, ["Open Workspace", "Open Git URL", "New Project"]);
  await clickButton(page, "Open Workspace");
  await page.waitForSelector("#open-workspace-choose-archive");
  await page.waitForSelector(savedWorkspace);
  assert.deepEqual(
    await page.$$eval(savedWorkspace, (buttons) =>
      buttons.map((button) => [button.value, button.textContent.trim()]),
    ),
    [[projectPath.split("/")[2], "Smoke Project"]],
  );
  await page.click(savedWorkspace);
  await page.waitForSelector(`${savedWorkspace}[aria-pressed="true"]`);
  await clickButton(page, "Open workspace", '[role="dialog"] button');
  await page.waitForSelector("#workspace-main-content");
  assert.equal(new URL(page.url()).pathname, projectPath);
  await open("/", privateActions);
  await clickButton(page, "Open Workspace");
  let archiveInput = await page.waitForSelector("#open-workspace-choose-archive");
  const badArchivePath = join(fixtureDirectory, "invalid.zip");
  await writeFile(badArchivePath, "this is not a ZIP");
  await archiveInput.uploadFile(badArchivePath);
  await page.waitForFunction(
    () => document.querySelector("#new-project-path")?.value === "invalid",
  );
  await setInputValue(page, "#new-project-path", "Imported Project");
  await clickButton(page, "Import project");
  await page.waitForSelector("#new-project-path-error");
  await clickButton(page, "Remove archive");
  await page.waitForSelector("#new-project-templates");
  archiveInput = await page.waitForSelector("#new-project-choose-archive");
  await archiveInput.uploadFile(archivePath);
  await page.waitForSelector("#new-project-templates", { hidden: true });
  await clickButton(page, "Import project");
  await page.waitForFunction(() => document.body.innerText.includes("Archive imported"));
  await clickButton(page, "Open project");
  await page.waitForSelector("#workspace-main-content");
  const archiveWorkspace = new URL(page.url()).pathname.replace(/\/files$/, "");
  assert.match(archiveWorkspace, /^\/workspaces\/browser-project-[a-f\d-]+$/);
  await page.removeScriptToEvaluateOnNewDocument(noFolderPicker.identifier);
  await open(`${archiveWorkspace}/files`, "#workspace-main-content");
  const archiveIsProjectRoot = await page.evaluate(async () => {
    const storage = await navigator.storage.getDirectory();
    const projects = await storage.getDirectoryHandle(".syntaxis-projects");
    const child = await projects.getDirectoryHandle("Imported Project");
    return child.isSameEntry(globalThis.__SYNTAXIS_BROWSER_WORKSPACE_ROOT__);
  });
  assert.equal(archiveIsProjectRoot, true);

  stage = "Files search, open, and HTML preview";
  await clickButton(page, "Search");
  await page.waitForSelector('input[aria-label="Search workspace"]', { timeout: 30_000 });
  await setInputValue(page, 'input[aria-label="Search workspace"]', "Preview smoke");
  await page.$eval('input[aria-label="Search workspace"]', (input) =>
    input.closest("form")?.requestSubmit(),
  );
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('[role="treeitem"]')].some((item) =>
        item.textContent?.includes("index.html"),
      ),
    { timeout: 30_000 },
  );
  await page.evaluate(() => {
    const item = [...document.querySelectorAll('[role="treeitem"]')].find((candidate) =>
      candidate.textContent?.includes("index.html"),
    );
    item?.click();
  });
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('[role="treeitem"]')].some(
        (item) => item.textContent?.includes("index.html") && item.ariaSelected === "true",
      ),
    { timeout: 30_000 },
  );
  await page.waitForSelector('button[aria-label="Show HTML preview"]');
  await clickButton(page, "Show HTML preview");
  const htmlFrameSelector = 'iframe[title="HTML preview"][srcdoc]';
  const previewFrameElement = await page.waitForSelector(htmlFrameSelector);
  const previewFrame = await previewFrameElement.contentFrame();
  assert.ok(previewFrame, "Files HTML preview should create a browsing context");
  assert.equal(await previewFrameElement.evaluate((frame) => frame.getAttribute("sandbox")), "");
  await previewFrame.waitForSelector("#preview-smoke", {
    timeout: 30_000,
  });
  await previewFrame.waitForFunction(
    () => getComputedStyle(document.querySelector("#preview-smoke")).color === "rgb(12, 34, 56)",
    { timeout: 30_000 },
  );
  const previewResult = await previewFrame.$eval("#preview-smoke", (element) => ({
    color: getComputedStyle(element).color,
    text: element.textContent,
  }));
  if (previewResult.text !== "Preview smoke" || previewResult.color !== "rgb(12, 34, 56)") {
    throw new Error(
      `Files HTML preview did not render the document and inline style: ${JSON.stringify(previewResult)}`,
    );
  }
  if (previewNetworkRequests.length > 0) {
    throw new Error(
      `Files HTML preview attempted external requests:\n${previewNetworkRequests.join("\n")}`,
    );
  }
  if (previewPolicyBlocks.length === 0) {
    throw new Error("Files HTML preview did not enforce its no-network content policy.");
  }
  await clickButton(page, "Show HTML source");
  await page.waitForSelector(htmlFrameSelector, { hidden: true });

  stage = "Interactive Linux terminal";
  await open(`${archiveWorkspace}/terminal`, "[data-terminal-shell]");
  await page.waitForFunction(() => globalThis.SyntaxisBrowserKernel?.version === 1, {
    timeout: 30_000,
  });
  const relayInput = "#terminal-wisp-relay";
  assert.equal(await page.$('button[aria-label="Terminal network settings"]'), null);
  const openRelaySettings = async () => {
    await page.click("#connection-settings-trigger");
    await clickButton(page, "Wisp relay");
  };
  await openRelaySettings();
  await page.waitForSelector(`${relayInput}:not([disabled])`);
  await setInputValue(page, relayInput, "https://not-a-wisp-url.invalid/");
  await clickButton(page, "Save relay");
  await page.waitForFunction(() =>
    document.querySelector("#terminal-wisp-result")?.textContent.includes("Enter one wss://"),
  );
  await page.waitForFunction(() =>
    document.querySelector("#terminal-wisp-help")?.textContent.includes("Leave blank to use"),
  );
  await setInputValue(page, relayInput, "");
  await page.waitForFunction(() => document.querySelector("#terminal-wisp-relay")?.value === "");
  await setInputValue(page, relayInput, "wss://my-relay.invalid/wisp/");
  await clickButton(page, "Save relay");
  await page.waitForFunction(() =>
    document.querySelector("#terminal-wisp-result")?.textContent.includes("Saved."),
  );
  await clickButton(page, "Close");
  await openRelaySettings();
  await page.waitForFunction(
    () => document.querySelector("#terminal-wisp-relay")?.value === "wss://my-relay.invalid/wisp/",
  );
  await setInputValue(page, relayInput, "");
  await clickButton(page, "Save relay");
  await page.waitForFunction(() =>
    document.querySelector("#terminal-wisp-result")?.textContent.includes("Saved."),
  );
  await clickButton(page, "Close");
  // Loading the bridge precedes the Linux guest's asynchronous terminal connection.
  await page.waitForSelector('button[aria-label="New terminal"]:not([disabled])', {
    timeout: 120_000,
  });
  await page.click('button[aria-label="Run command"]');
  const command = await page.waitForFunction(() =>
    [...document.querySelectorAll(".syntaxis-menu-content [role=option]")].find((item) =>
      item.textContent.includes("npm run smoke"),
    ),
  );
  const menu = await page.$eval(".syntaxis-menu-content", (element) => element.textContent);
  assert.match(menu, /npm run smoke/);
  assert.doesNotMatch(menu, /Linux · system information/);
  await command.asElement().click();
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll(".xterm-rows > div")].some(
        (row) => row.textContent?.trim() === "project-command-ran",
      ),
    { timeout: 120_000 },
  );
  await page.click('button[aria-label="New terminal"]:not([disabled])');
  await page.waitForSelector("#terminal-name", { timeout: 30_000 });
  await setInputValue(page, "#terminal-name", "smoke shell");
  await clickButton(page, "Create terminal");
  await page.waitForFunction(
    () =>
      document.activeElement?.matches(".xterm-helper-textarea") &&
      /\/workspace\s+⇒$/.test(document.querySelector(".xterm-rows")?.textContent?.trim() ?? ""),
    { timeout: 60_000 },
  );
  await page.keyboard.type(
    "printf 'terminal-smoke\\n'; printf 'guest persisted' > linux-smoke.txt",
  );
  await page.keyboard.press("Enter");
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll(".xterm-rows > div")].some(
        (row) => row.textContent?.trim() === "terminal-smoke",
      ),
    { timeout: 30_000 },
  );
  await page.waitForFunction(
    async () => {
      try {
        const root = globalThis.__SYNTAXIS_BROWSER_WORKSPACE_ROOT__;
        return (
          (await (await (await root.getFileHandle("linux-smoke.txt")).getFile()).text()) ===
          "guest persisted"
        );
      } catch {
        return false;
      }
    },
    { timeout: 60_000 },
  );
  await page.keyboard.type("sleep 30");
  await page.keyboard.press("Enter");
  await page.keyboard.down("Control");
  await page.keyboard.press("c");
  await page.keyboard.up("Control");
  await page.keyboard.type("printf resumed > cancelled-smoke.txt");
  await page.keyboard.press("Enter");
  await page.waitForFunction(
    async () => {
      try {
        const root = globalThis.__SYNTAXIS_BROWSER_WORKSPACE_ROOT__;
        return (
          (await (await (await root.getFileHandle("cancelled-smoke.txt")).getFile()).text()) ===
          "resumed"
        );
      } catch {
        return false;
      }
    },
    { timeout: 30_000 },
  );

  stage = "Linux server preview across workspace modules";
  await clickLink(page, "Preview");
  await page.waitForFunction(
    () => document.querySelector('[aria-current="page"]')?.textContent.trim() === "Preview",
  );
  if (await page.$('section[aria-label="Linux server preview"]')) {
    await page.waitForSelector('button[aria-label="Connect to the preview target"]:enabled');
    await clickButton(page, "Preview settings");
    const startCommand = 'input[list="preview-start-commands"]';
    const stopCommand = 'input[list="preview-stop-commands"]';
    await setInputValue(page, startCommand, "npm run dev");
    await setInputValue(page, stopCommand, "printf stopped > preview-stopped.txt");
    await clickButton(page, "Save settings");
    const startButton = 'button[aria-label="Start the configured preview command"]:enabled';
    await page.waitForSelector(startButton);
    await page.click(startButton);
    const guestFrameSelector = 'iframe[title="Linux application preview"]';
    const guestElement = await page.waitForSelector(guestFrameSelector, { visible: true });
    const guestFrame = await guestElement.contentFrame();
    assert.ok(guestFrame, "Linux server preview should create a browsing context");
    await guestFrame.waitForSelector("button");
    await guestFrame.click("button");
    await guestFrame.waitForFunction(() => document.querySelector("button")?.textContent === "1");
    const guestLease = await guestElement.evaluate((frame) => frame.dataset.guestPreview);

    await clickLink(page, "Files");
    await page.waitForSelector(guestFrameSelector, { hidden: true });
    await clickLink(page, "Preview");
    const restoredElement = await page.waitForSelector(guestFrameSelector, { visible: true });
    assert.equal(await restoredElement.evaluate((frame) => frame.dataset.guestPreview), guestLease);
    const restoredFrame = await restoredElement.contentFrame();
    assert.ok(restoredFrame, "Linux server preview should retain its browsing context");
    assert.equal(await restoredFrame.$eval("button", (button) => button.textContent), "1");
    await restoredFrame.click("button");
    await restoredFrame.waitForFunction(
      () => document.querySelector("button")?.textContent === "2",
    );
    const stopButton = 'button[aria-label="Stop the preview command"]:enabled';
    await page.waitForSelector(stopButton);
    await page.click(stopButton);
    await page.waitForSelector(guestFrameSelector, { hidden: true });
    await page.waitForSelector(startButton);
    const workspaceId = archiveWorkspace.split("/").at(-1);
    const stopped = await page.evaluate(
      (id) =>
        SyntaxisBrowserKernel.execute(
          id,
          `
        test "$(cat preview-stopped.txt)" = stopped && node -e '
          const server = require("node:net").createServer();
          server.once("error", () => process.exit(1));
          server.listen(5173, "127.0.0.1", () => server.close());
        '
      `,
        ),
      workspaceId,
    );
    assert.equal(stopped.exitCode, 0, JSON.stringify(stopped));
    await page.reload();
    await page.waitForSelector(startButton);
    await clickButton(page, "Preview settings");
    assert.equal(await page.$eval(startCommand, (input) => input.value), "npm run dev");
    await clickButton(page, "Preview settings");
  } else {
    assert.match(
      await page.$eval("#workspace-main-content", (element) => element.textContent),
      /needs an isolated preview origin/,
    );
  }

  stage = "Git initialization";
  await open(`${archiveWorkspace}/git`, "#workspace-main-content");
  await page.waitForFunction(() => globalThis.SyntaxisBrowserGit?.version === 1, {
    timeout: 30_000,
  });
  await page.waitForFunction(() => document.body.innerText.includes("Initialize repository"), {
    timeout: 30_000,
  });
  await clickButton(page, "Initialize repository");
  await page.waitForFunction(() => document.body.innerText.includes("Initialized Git repository"), {
    timeout: 30_000,
  });

  stage = "Guest Pi RPC and browser notifications";
  await open(`${archiveWorkspace}/ai`, '[aria-label="AI assistant"]');
  await page.waitForFunction(() =>
    [...document.querySelectorAll("button:enabled")].some(
      (button) => button.textContent.trim() === "New chat",
    ),
  );
  await clickButton(page, "New chat", "button:enabled");
  await page.waitForSelector("#syntaxis-ai-composer:enabled", { timeout: 120_000 });
  await page.waitForFunction(() => new URL(location.href).searchParams.has("sessionId"));
  const conversationUrl = page.url();
  await page.reload();
  await page.waitForSelector("#syntaxis-ai-composer:enabled", { timeout: 90_000 });
  assert.equal(page.url(), conversationUrl);
  await page.evaluate(async (id) => {
    const api = SyntaxisBrowserKernel;
    const connection = await api.connect(id, { id, slug: id, name: "Imported Project" });
    try {
      await api.send(connection, { type: "hello", version: 2 });
      await api.receive(connection);
      await api.send(connection, {
        type: "create",
        name: "Notification smoke",
        command: "exit 7",
        size: { columns: 80, rows: 24 },
      });
      while ((await api.receive(connection)).type !== "lifecycle") {}
    } finally {
      api.disconnect(connection);
    }
  }, archiveWorkspace.split("/").at(-1));
  const notificationBell = 'button[aria-label^="Notifications,"]';
  await page.waitForSelector(notificationBell);
  await page.click(notificationBell);
  await page.waitForFunction(() => document.body.innerText.includes("Notification smoke"));

  stage = "cached Recent Projects icons";
  const archiveActions = 'summary[aria-label="Project actions for Imported Project"]';
  await open("/", archiveActions);
  await page.waitForFunction(
    (selector) => {
      const row = document.querySelector(selector)?.closest("article");
      const image = row?.querySelector('img[src^="data:image/svg+xml;base64,"]');
      return image?.naturalWidth > 0 && row.querySelector('[title="Node.js"]');
    },
    {},
    archiveActions,
  );

  stage = "browser project data deletion";
  const archiveSlug = archiveWorkspace.split("/").at(-1);
  const sessionKey = `syntaxis.files.session.${archiveSlug}`;
  const draftKey = `syntaxis:ai-draft:${archiveSlug}:deletion-smoke`;
  const diskName = await page.evaluate(
    async (sessionKey, draftKey) => {
      localStorage.setItem(sessionKey, "editor state");
      localStorage.setItem(draftKey, "unsent draft");
      const storage = await navigator.storage.getDirectory();
      const projects = await storage.getDirectoryHandle(".syntaxis-projects");
      const project = await projects.getDirectoryHandle("Imported Project");
      const registry = await new Promise((resolve, reject) => {
        const request = indexedDB.open("syntaxis-unkernel");
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        const roots = await new Promise((resolve, reject) => {
          const request = registry.transaction("roots").objectStore("roots").getAll();
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        for (const { id, handle } of roots) {
          if (await project.isSameEntry(handle)) return id;
        }
      } finally {
        registry.close();
      }
    },
    sessionKey,
    draftKey,
  );
  assert.ok(diskName, "Linux must register the archive project's persistent disk.");
  assert.ok((await browserDiskBlocks(page, diskName)) > 0);
  await page.click(archiveActions);
  await clickButton(page, "Delete…", "details[open] button");
  await page.waitForSelector('[role="dialog"]');
  await clickButton(page, "Cancel");
  await page.waitForSelector('[role="dialog"]', { hidden: true });
  assert.ok(await page.$(archiveActions));
  await clickButton(page, "Delete…", "details[open] button");
  await confirmFileDeletion(page);
  await page.evaluate(
    (diskName) =>
      new Promise((acquired) => {
        let release;
        const held = new Promise((resolve) => {
          release = resolve;
        });
        const request = navigator.locks.request(`syntaxis-unkernel:${diskName}`, async () => {
          acquired();
          await held;
        });
        globalThis.releaseSmokeDiskLock = () => {
          release();
          return request;
        };
      }),
    diskName,
  );
  await clickButton(page, "Delete files and remove");
  await page.waitForFunction(() =>
    document.querySelector('[role="dialog"] [role="alert"]')?.textContent.includes("other tabs"),
  );
  assert.ok((await browserDiskBlocks(page, diskName)) > 0);
  await page.evaluate(() => globalThis.releaseSmokeDiskLock());
  await clickButton(page, "Delete files and remove");
  await page.waitForSelector(archiveActions, { hidden: true });
  assert.equal(await browserDiskBlocks(page, diskName), 0);
  assert.deepEqual(
    await page.evaluate(
      async (sessionKey, draftKey) => {
        const storage = await navigator.storage.getDirectory();
        const projects = await storage.getDirectoryHandle(".syntaxis-projects");
        const contents = [];
        for await (const name of projects.keys()) contents.push(name);
        return [
          contents.includes("Imported Project"),
          contents.includes("Smoke Project"),
          localStorage.getItem(sessionKey),
          localStorage.getItem(draftKey),
        ];
      },
      sessionKey,
      draftKey,
    ),
    [false, true, null, null],
  );

  if (serverRequests.length > 0) {
    throw new Error(`Browser local flows attempted server APIs:\n${serverRequests.join("\n")}`);
  }
  if (browserErrors.length > 0) {
    throw new Error(`Browser errors:\n${browserErrors.join("\n")}`);
  }
  console.log("Browser shared-shell smoke passed.");
} catch (error) {
  const body = await page
    .$eval("body", (element) => element.innerText)
    .catch(() => "<unavailable>");
  console.error(`Browser smoke failed during ${stage}.\n${body.slice(0, 4_000)}`);
  throw error;
} finally {
  await browser.close();
  if (staticServer) await new Promise((accept) => staticServer.close(accept));
  await rm(fixtureDirectory, { recursive: true, force: true });
}

async function setInputValue(page, selector, value) {
  await page.$eval(
    selector,
    (element, next) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(element, next);
      element.dispatchEvent(new Event("input", { bubbles: true }));
    },
    value,
  );
}

async function browserDiskBlocks(page, diskName) {
  return page.evaluate(async (diskName) => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open(`kwdisk:${diskName}-v1`);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      return await new Promise((resolve, reject) => {
        const request = db.transaction("blocks").objectStore("blocks").count();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    } finally {
      db.close();
    }
  }, diskName);
}

async function confirmFileDeletion(page) {
  await page.waitForSelector("#remove-workspace-files");
  await page.click("#remove-workspace-files");
  const slider = 'input[aria-label="Slide to confirm delete"]';
  await page.waitForSelector(slider);
  await page.waitForFunction(() =>
    [...document.querySelectorAll('[role="dialog"] button')].some(
      (button) => button.textContent.trim() === "Delete files and remove" && button.disabled,
    ),
  );
  await page.focus(slider);
  await page.keyboard.press("End");
  await page.waitForSelector(`${slider}[aria-valuetext="Deletion confirmed"]`);
}

async function clickButton(page, label, selector = "button") {
  const clicked = await page.evaluate(
    (text, selector) => {
      const button = [...document.querySelectorAll(selector)].find(
        (candidate) =>
          (candidate.getAttribute("aria-label") ?? candidate.textContent?.trim()) === text,
      );
      button?.click();
      return Boolean(button);
    },
    label,
    selector,
  );
  if (!clicked) throw new Error(`Browser action was not rendered: ${label}`);
}

async function clickLink(page, label) {
  const clicked = await page.evaluate((text) => {
    const link = [...document.querySelectorAll("a")].find(
      (candidate) => candidate.textContent?.trim() === text,
    );
    link?.click();
    return Boolean(link);
  }, label);
  if (!clicked) throw new Error(`Browser navigation was not rendered: ${label}`);
}

function contentType(path) {
  return (
    {
      ".css": "text/css; charset=utf-8",
      ".html": "text/html; charset=utf-8",
      ".ico": "image/x-icon",
      ".js": "text/javascript; charset=utf-8",
      ".mjs": "text/javascript; charset=utf-8",
      ".json": "application/json; charset=utf-8",
      ".png": "image/png",
      ".svg": "image/svg+xml",
      ".wasm": "application/wasm",
      ".woff2": "font/woff2",
    }[extname(path)] ?? "application/octet-stream"
  );
}
