import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { policiesAllowFrame } from "./frame-policy.js";

const app = new URL("https://ide.example.com/workspaces/demo/preview");
const preview = new URL("https://preview.example.com");
const allows = (policy, target = preview, self = app) => policiesAllowFrame([policy], target, self);

test("frame-src sources are matched like the browser does", () => {
  expect(allows("frame-src 'self' blob: data:")).toBe(false);
  expect(allows("frame-src 'self' https://preview.example.com")).toBe(true);
  expect(allows("frame-src preview.example.com")).toBe(true);
  expect(allows("frame-src https://*.example.com")).toBe(true);
  expect(allows("frame-src https://*.other.com")).toBe(false);
  expect(allows("frame-src https:")).toBe(true);
  expect(allows("frame-src *")).toBe(true);
  expect(allows("frame-src 'none'")).toBe(false);
  expect(allows("frame-src https://preview.example.com:8443")).toBe(false);
  expect(allows("frame-src https://preview.example.com/__syntaxis_preview__.html")).toBe(true);
});

test("frame-src falls back to child-src, then default-src", () => {
  expect(allows("default-src 'self'")).toBe(false);
  expect(allows("default-src 'self'; child-src https:")).toBe(true);
  expect(allows("default-src https:; frame-src 'self'")).toBe(false);
  expect(allows("script-src 'self'")).toBe(true);
  expect(policiesAllowFrame([], preview, app)).toBe(true);
});

test("every policy must allow the frame", () => {
  expect(policiesAllowFrame(["frame-src https:", "frame-src 'self'"], preview, app)).toBe(false);
});

test("loopback preview hosts need their port", () => {
  const local = new URL("http://127.0.0.1:4175");
  const self = new URL("http://localhost:8080/");
  expect(allows("frame-src http://127.0.0.1:4175", local, self)).toBe(true);
  expect(allows("frame-src http://127.0.0.1", local, self)).toBe(false);
  expect(allows("frame-src http://127.0.0.1:*", local, self)).toBe(true);
});

test("the hosted app's CSP is parsed", () => {
  const config = JSON.parse(
    readFileSync(new URL("../../../../apps/browser/vercel.json", import.meta.url), "utf8"),
  );
  const policy = config.headers
    .flatMap((rule) => rule.headers)
    .find((header) => header.key === "Content-Security-Policy").value;
  expect(allows(policy, new URL("https://ide.example.com/blob"))).toBe(true);
  expect(allows(policy)).toBe(false);
});
