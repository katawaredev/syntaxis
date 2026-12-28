import { notify } from "./notifications.js";
import { GuestPiAuth } from "./guest-pi-auth.js";
import { history, message, model, tool } from "./pi-mapping.js";
import { startPi } from "./pi-transport.js";

const cwd = "/workspace";
// Pi's v3 session files live under the guest agent directory. Reading the
// index directly avoids loading the complete Pi SDK in a second guest process.
const sessionHelper = String.raw`
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const [operation, value] = process.argv.slice(1);
const agent = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
const dir = process.env.PI_CODING_AGENT_SESSION_DIR || join(agent, "sessions", "--workspace--");

async function* entries(path) {
  let pending = "";
  for await (const chunk of createReadStream(path, { encoding: "utf8" })) {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop();
    for (const line of lines) {
      try { yield JSON.parse(line); } catch {}
    }
  }
  if (pending.trim()) {
    try { yield JSON.parse(pending); } catch {}
  }
}

async function list() {
  const records = [];
  const files = await readdir(dir, { withFileTypes: true }).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return [];
  });
  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith(".jsonl")) continue;
    if (operation === "resolve" && !file.name.endsWith("_" + value + ".jsonl")) continue;
    const path = join(dir, file.name);
    const record = { path, title: "", message_count: 0 };
    const query = operation === "search" ? value.trim().toLowerCase() : "";
    const matches = [];
    let firstMessage = "";
    try {
      for await (const entry of entries(path)) {
        if (!record.id) {
          if (entry.type !== "session" || typeof entry.id !== "string" || entry.cwd !== process.cwd()) break;
          record.id = entry.id;
          if (operation === "resolve" && record.id === value) return { path };
          record.updated_at_ms = Date.parse(entry.timestamp) || 0;
          continue;
        }
        if (entry.type === "session_info") record.title = entry.name || "";
        if (entry.type !== "message") continue;
        record.message_count++;
        record.updated_at_ms = Math.max(record.updated_at_ms, Date.parse(entry.timestamp) || 0);
        const { role, content } = entry.message;
        if (role !== "user" && role !== "assistant") continue;
        const text = typeof content === "string" ? content : (content ?? []).filter(part => part.type === "text").map(part => part.text).join(" ");
        if (role === "user" && !firstMessage) firstMessage = text.slice(0, 80);
        if (query && matches.length < 100) {
          const lower = text.toLowerCase();
          const offset = lower.indexOf(query);
          if (offset >= 0) matches.push({ role, snippet: text.slice(Math.max(0, offset - 40), offset + 140), match_count: lower.split(query).length - 1 });
        }
      }
      if (!record.id) continue;
      record.title = record.title || firstMessage || "New chat";
      if (query) {
        records.push(...matches.map(match => ({ ...match, session_id: record.id, title: record.title, updated_at_ms: record.updated_at_ms })));
        if (records.length >= 100) break;
      } else {
        records.push(record);
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return operation === "resolve" ? null : records.sort((a, b) => b.updated_at_ms - a.updated_at_ms);
}

if (operation === "create") {
  await mkdir(dir, { recursive: true });
  const id = randomUUID();
  const timestamp = new Date().toISOString();
  const path = join(dir, timestamp.replace(/[:.]/g, "-") + "_" + id + ".jsonl");
  await writeFile(path, JSON.stringify({ type: "session", id, timestamp, cwd: process.cwd(), version: 3 }) + "\n", { flag: "wx", mode: 0o600 });
  console.log(JSON.stringify({ path }));
} else if (operation === "export") {
  const path = "/tmp/syntaxis-pi-" + value + ".html";
  try { process.stdout.write(await readFile(path, "utf8")); } finally { await unlink(path); }
} else {
  const records = await list();
  if (operation === "delete") {
    const record = records.find(entry => entry.id === value);
    if (record && (await lstat(record.path)).isFile()) await unlink(record.path);
  } else {
    console.log(JSON.stringify(operation === "search" ? records.slice(0, 100) : records));
  }
}
`;

async function guestCommand(vm, executable, args, timeout = 90_000) {
  const result = await vm.exec(executable, args, {
    cwd,
    maxBuffer: 8 * 1024 * 1024,
    signal: AbortSignal.timeout(timeout),
  });
  if (result.exitCode !== 0) throw new Error(result.stderr.trim() || "Pi guest command failed.");
  return result.stdout;
}

function snapshot(state, entries, stats, commands) {
  const projected = history(entries);
  const active = stats.contextUsage;
  return {
    id: state.sessionId,
    title:
      state.sessionName ||
      projected.messages.find((item) => item.role === "user")?.content.slice(0, 80) ||
      "New chat",
    ...projected,
    selected_model_id: state.model ? model(state.model).id : null,
    thinking_level: state.thinkingLevel || "off",
    usage: {
      total_tokens: stats.tokens?.total ?? 0,
      context_tokens: active?.tokens ?? null,
      context_window: active?.contextWindow ?? null,
      context_percent: active?.percent == null ? null : Math.min(100, Math.round(active.percent)),
      cost_microusd: Math.max(0, Math.round((stats.cost ?? 0) * 1_000_000)),
      total_messages: projected.messages.length,
      tool_calls: stats.toolCalls ?? 0,
    },
    status_message: "Ready",
    running: false,
    pending_messages: 0,
    steering_queue: [],
    follow_up_queue: [],
    supports_queued_prompts: true,
    commands: [
      ...commands.map(({ name, description }) => ({
        name,
        // Extension commands may omit descriptions; the shared model requires one.
        description: description ?? "",
        argument_hint: null,
        interactive: false,
      })),
      ...["login", "logout", "settings", "resume"].map((name) => ({
        name,
        description: "Open in Pi’s terminal",
        argument_hint: null,
        interactive: true,
      })),
    ],
    extension_request: null,
    extension_title: null,
    extension_statuses: [],
    extension_widgets: [],
    requested_composer_text: null,
  };
}

export class GuestPi {
  sessions = new Map();
  selection = Promise.resolve();
  nodeReady;
  ready;
  credentialsRevision = 0;

  constructor(vm) {
    this.vm = vm;
    this.auth = new GuestPiAuth(
      vm,
      () => this.install(),
      () => {
        this.credentialsRevision++;
        this.persist();
      },
    );
  }

  // The guest writes its disk back lazily. Flush after sign-in, sign-out and
  // finished turns so closing the tab soon afterwards keeps the change.
  persist() {
    void this.vm.sync?.().catch(() => {});
  }

  install() {
    // Installs fail sooner when a download stalls; see toolchains.mjs.
    this.ready ??= guestCommand(this.vm, "sh", ["-c", "syntaxis-install pi"], 20 * 60_000).catch(
      (error) => {
        this.ready = undefined;
        throw error;
      },
    );
    return this.ready;
  }

  async files(operation, id = "") {
    this.nodeReady ??= guestCommand(
      this.vm,
      "sh",
      ["-c", "syntaxis-install node"],
      10 * 60_000,
    ).catch((error) => {
      this.nodeReady = undefined;
      throw error;
    });
    await this.nodeReady;
    const raw = await guestCommand(this.vm, "node", [
      "--input-type=module",
      "-e",
      sessionHelper,
      operation,
      id,
    ]);
    return operation === "export" ? raw : JSON.parse(raw || "null");
  }

  async refresh(session) {
    const [state, entries, stats, commands] = await Promise.all(
      ["get_state", "get_entries", "get_session_stats", "get_commands"].map((name) =>
        session.rpc.call(name),
      ),
    );
    session.snapshot = snapshot(state, entries, stats, commands.commands);
    session.used = Date.now();
    return session.snapshot;
  }

  select(workspace, id, fork) {
    const result = this.selection.then(async () => {
      const previous = this.sessions.get(id);
      if (previous && !fork) {
        if (previous.busy || previous.credentialsRevision === this.credentialsRevision)
          return previous;
        previous.rpc.close();
      }
      if (this.sessions.size >= 2) {
        const idle = [...this.sessions.values()]
          .filter((session) => !session.busy)
          .sort((a, b) => a.used - b.used)[0];
        if (!idle) throw new Error("Two Pi conversations are already running.");
        idle.rpc.close();
      }
      await this.install();
      const file = id
        ? ((await this.files("resolve", id)) ??
          (await this.files("list")).find((entry) => entry.id === id))
        : await this.files("create");
      if (!file) throw new Error("This Pi conversation is unavailable.");
      const session = {
        workspace,
        listeners: new Set(),
        events: [],
        tools: new Map(),
        credentialsRevision: this.credentialsRevision,
      };
      session.rpc = await startPi(
        this.vm,
        ["--session", file.path],
        (event) => this.event(session, event),
        (error) => {
          if (this.sessions.get(session.snapshot?.id) === session)
            this.sessions.delete(session.snapshot.id);
          if (session.busy) {
            this.publish(session, { type: "failed", message: error.message });
            this.notification(
              session,
              "failed",
              "Pi stopped unexpectedly. Open the chat for details.",
            );
          }
          this.end(session);
        },
      );
      try {
        if (fork) {
          const result = await session.rpc.call(fork.type, fork.fields);
          if (result?.cancelled) throw new Error("Pi cancelled the fork.");
        }
        const state = await this.refresh(session);
        this.sessions.set(state.id, session);
        return session;
      } catch (error) {
        session.rpc.close(error);
        throw error;
      }
    });
    this.selection = result.catch(() => {});
    return result;
  }

  publish(session, event) {
    if (session.events.length === 2048) session.events.shift();
    session.events.push(event);
    for (const listener of session.listeners) listener(event);
  }

  end(session) {
    session.busy = false;
    for (const listener of session.listeners) listener(null);
    session.listeners.clear();
    session.events = [];
  }

  notification(session, kind, text) {
    notify(
      session.workspace,
      { type: "agent", session_id: session.snapshot.id },
      kind,
      session.snapshot.title,
      text,
    );
  }

  async finish(session, aborted) {
    if (!session.busy || session.finishing) return;
    session.finishing = true;
    try {
      const state = await this.refresh(session);
      state.turn_state = aborted ? "interrupted" : session.failure ? "failed" : "completed";
      if (aborted) state.status_message = "Response interrupted";
      this.publish(session, { type: "conversation_updated", ...state });
      if (session.failure && !aborted)
        this.publish(session, { type: "failed", message: session.failure });
      if (!aborted) {
        this.notification(
          session,
          session.failure ? "failed" : "completed",
          session.failure
            ? "Pi needs attention. Open the chat for details."
            : "Pi finished responding.",
        );
      }
    } catch (error) {
      this.publish(session, { type: "failed", message: error.message });
    } finally {
      session.finishing = false;
      this.end(session);
      this.persist();
    }
  }

  event(session, event) {
    if (!session.busy) return;
    const publish = (update) => this.publish(session, update);
    switch (event.type) {
      case "message_start":
        if (event.message.role === "assistant") session.reply = crypto.randomUUID();
        break;
      case "message_update": {
        const delta = event.assistantMessageEvent;
        if (session.reply && (delta?.type === "text_delta" || delta?.type === "thinking_delta")) {
          publish({
            type: delta.type === "text_delta" ? "assistant_delta" : "assistant_thinking_delta",
            message_id: session.reply,
            text: delta.delta,
          });
        }
        break;
      }
      case "message_end": {
        const item = message(event.message, session.reply ?? crypto.randomUUID());
        if (item?.role === "user")
          publish({ type: "user_message", ...item, id: crypto.randomUUID() });
        if (item?.role === "assistant") {
          if (item.content || item.thinking) publish({ type: "assistant_completed", ...item });
          session.reply = undefined;
          session.failure = event.message.errorMessage;
        }
        break;
      }
      case "tool_execution_start":
        session.tools.set(event.toolCallId, event.args);
        publish({ type: "tool_started", id: event.toolCallId, name: event.toolName });
        break;
      case "tool_execution_update":
        publish({
          type: "tool_updated",
          id: event.toolCallId,
          output: (event.partialResult?.content ?? [])
            .filter((part) => part.type === "text")
            .map((part) => part.text)
            .join("")
            .slice(0, 32768),
        });
        break;
      case "tool_execution_end": {
        const item = tool(
          event.toolCallId,
          event.toolName,
          session.tools.get(event.toolCallId),
          event.result,
          event.isError,
        );
        publish({
          type: event.isError ? "tool_failed" : "tool_completed",
          id: item.id,
          output: item.output,
        });
        session.tools.delete(event.toolCallId);
        break;
      }
      case "extension_ui_request":
        if (["select", "confirm", "input", "editor"].includes(event.method)) {
          publish({
            type: "extension_requested",
            id: event.id,
            method: event.method,
            title: event.title || "Pi",
            message: event.message || "",
            options: event.options ?? [],
            placeholder: event.placeholder ?? null,
            prefill: event.prefill ?? null,
          });
          this.notification(session, "attention", "Pi is waiting for your input.");
        }
        break;
      case "agent_settled":
        void this.finish(session, event.aborted);
        break;
    }
  }

  subscribe(session, listener) {
    if (!session.busy) {
      // A turn may have settled between opening the chat and subscribing.
      listener({ type: "conversation_updated", ...session.snapshot, running: false });
      listener(null);
      return () => {};
    }
    listener({
      type: "conversation_updated",
      ...session.snapshot,
      running: true,
      turn_state: "working",
      status_message: "Working",
    });
    for (const event of session.events) listener(event);
    session.listeners.add(listener);
    return () => session.listeners.delete(listener);
  }

  async run(session, operation, value, listener) {
    if (session.busy) throw new Error("Pi is already responding.");
    session.busy = true;
    session.failure = undefined;
    session.reply = undefined;
    session.tools.clear();
    const unsubscribe = this.subscribe(session, listener);
    try {
      if (operation === "compact") {
        await session.rpc.call("compact", { customInstructions: value ?? undefined }, 180_000);
        await this.finish(session, false);
      } else {
        const result = await session.rpc.call("prompt", prompt(value), 60_000);
        if (result?.disposition === "handled") await this.finish(session, false);
      }
      return unsubscribe;
    } catch (error) {
      if (session.busy && !session.finishing) {
        this.publish(session, { type: "failed", message: error.message });
        this.end(session);
      }
      return unsubscribe;
    }
  }

  async operation(workspace, op, id, value) {
    switch (op) {
      case "list": {
        if (!this.nodeReady && !this.ready) {
          const result = await this.vm.exec(
            "sh",
            [
              "-c",
              'test -d "${PI_CODING_AGENT_SESSION_DIR:-${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/sessions/--workspace--}"',
            ],
            { cwd, signal: AbortSignal.timeout(10_000) },
          );
          if (result.exitCode === 1) return [];
          if (result.exitCode !== 0) throw new Error("Could not check the Pi session directory.");
        }
        const files = await this.files("list");
        const combined = new Map(files.map(({ path: _path, ...entry }) => [entry.id, entry]));
        for (const [id, session] of this.sessions) {
          combined.set(id, {
            id,
            title: session.snapshot.title,
            message_count: session.snapshot.messages.length,
            updated_at_ms: session.used,
            running: !!session.busy,
          });
        }
        return [...combined.values()].sort((a, b) => b.updated_at_ms - a.updated_at_ms);
      }
      case "search":
        return value.trim() ? this.files("search", value) : [];
      case "models":
      case "refresh_models":
        if (!id) return [];
        return (
          await (await this.select(workspace, id)).rpc.call("get_available_models")
        ).models.map(model);
      case "cancel": {
        // Stopping must not wait behind another chat's start-up in select(),
        // and an idle chat needs no Pi process just to be cancelled.
        const session = this.sessions.get(id);
        if (session?.busy) await session.rpc.call("abort");
        return null;
      }
      case "delete": {
        const session = this.sessions.get(id);
        if (session?.busy) throw new Error("Stop Pi before deleting this conversation.");
        session?.rpc.close();
        await this.files("delete", id);
        return null;
      }
    }
    const fork =
      op === "fork"
        ? { type: "fork", fields: { entryId: value } }
        : op === "clone"
          ? { type: "clone" }
          : null;
    const session = await this.select(workspace, id, fork);
    switch (op) {
      case "create":
      case "open":
      case "clone":
      case "fork":
        return { ...session.snapshot, running: !!session.busy };
      case "model": {
        const separator = value.indexOf("/");
        await session.rpc.call("set_model", {
          provider: value.slice(0, separator),
          modelId: value.slice(separator + 1),
        });
        await this.refresh(session);
        break;
      }
      case "thinking":
        await session.rpc.call("set_thinking_level", { level: value });
        await this.refresh(session);
        break;
      case "rename":
        await session.rpc.call("set_session_name", { name: value });
        session.snapshot.title = value;
        break;
      case "deliver": {
        await session.rpc.call(
          value.delivery === "follow_up" ? "follow_up" : "steer",
          prompt(value),
        );
        break;
      }
      case "extension":
        await session.rpc.write({ type: "extension_ui_response", ...value });
        break;
      case "export": {
        const name = crypto.randomUUID();
        await session.rpc.call("export_html", { outputPath: `/tmp/syntaxis-pi-${name}.html` });
        return this.files("export", name);
      }
      default:
        throw new Error("Unsupported Pi operation.");
    }
    return null;
  }
}

function prompt(value) {
  return {
    message: [value.active_file_reference, value.text].filter(Boolean).join("\n\n"),
    images: value.images.map(({ data, mime_type: mimeType }) => ({
      type: "image",
      data,
      mimeType,
    })),
  };
}
