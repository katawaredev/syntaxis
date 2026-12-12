import { expect, test } from "bun:test";
import { runSession } from "./session.js";

function fixture(...messages) {
  const events = [];
  const calls = [];
  const channel = {
    recv: () => messages.shift(),
    send: (event) => events.push(event),
  };
  const view = {
    document: { getElementById: () => null },
    matchMedia: () => ({ matches: false }),
  };
  const renderer = {
    mount(id, emit) {
      calls.push(["mount", id]);
      emit("ready");
    },
    write: (id, data) => calls.push(["write", id, data]),
    action: (id, action) => calls.push(["action", id, action]),
    dispose: (id) => calls.push(["dispose", id]),
  };
  return { events, calls, channel, renderer, view };
}

test("a single session preserves binary output and command order through close", async () => {
  const f = fixture("t", [0, 255], "clear", [10], null, [1]);
  await runSession(f.channel, f.renderer, f.view);
  expect(f.events).toEqual([{ kind: "ready" }]);
  expect(f.calls).toEqual([
    ["mount", "t"],
    ["write", "t", [0, 255]],
    ["action", "t", "clear"],
    ["write", "t", [10]],
    ["dispose", "t"],
  ]);
});

test("a pending receive cannot write to or close a replacement terminal", async () => {
  const pending = Promise.withResolvers();
  const old = fixture("t", pending.promise, null);
  const first = runSession(old.channel, old.renderer, old.view);
  const next = fixture("t", [2], null);
  await runSession(next.channel, next.renderer, next.view);
  pending.resolve([1]);
  await first;
  expect(old.calls).toEqual([
    ["mount", "t"],
    ["dispose", "t"],
  ]);
  expect(next.calls).toEqual([
    ["mount", "t"],
    ["write", "t", [2]],
    ["dispose", "t"],
  ]);
});

test("mobile resize and scroll share a frame and release listeners on disconnect", async () => {
  const f = fixture("mobile", null);
  const shell = { style: { maxHeight: "80vh" }, getBoundingClientRect: () => ({ top: 50 }) };
  const viewport = new EventTarget();
  Object.assign(viewport, { offsetTop: 0, height: 500 });
  let frames = 0;
  let cancelled;
  const view = {
    document: { getElementById: () => ({ closest: () => shell }) },
    matchMedia: () => ({ matches: true }),
    visualViewport: viewport,
    requestAnimationFrame: () => ++frames,
    cancelAnimationFrame: (frame) => {
      cancelled = frame;
    },
  };
  const session = runSession(f.channel, f.renderer, view);
  await Promise.resolve();
  viewport.dispatchEvent(new Event("scroll"));
  viewport.dispatchEvent(new Event("resize"));
  await session;
  viewport.dispatchEvent(new Event("resize"));
  expect(frames).toBe(1);
  expect(cancelled).toBe(1);
  expect(shell.style.maxHeight).toBe("80vh");
});

test("mount failure reports the error and releases the renderer", async () => {
  const f = fixture("missing");
  f.renderer.mount = () => {
    throw new Error("No container");
  };
  await runSession(f.channel, f.renderer, f.view);
  expect(f.events).toEqual([{ kind: "error", message: "No container" }]);
  expect(f.calls).toEqual([["dispose", "missing"]]);
});
