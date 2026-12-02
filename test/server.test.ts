import assert from "node:assert/strict";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { loadDemo } from "../src/demo.js";
import { DASHBOARD_HTML } from "../src/generated/assets.js";
import { Pricing } from "../src/pricing.js";
import { createDashboardServer, isLoopbackHost } from "../src/server.js";
import { Store } from "../src/store.js";

const store = new Store({ adapters: [], pricing: new Pricing(), host: { home: "/nonexistent", env: {} }, demo: true });
loadDemo(store, Date.parse("2026-12-01T18:00:00Z"));
const server = createDashboardServer(store, DASHBOARD_HTML);
let port = 0;

before(() => new Promise<void>((r) => server.listen(0, "127.0.0.1", () => { port = (server.address() as AddressInfo).port; r(); })));
after(() => new Promise<void>((r) => server.close(() => r())));

function get(path: string, host = `127.0.0.1:${port}`, method = "GET"): Promise<{ status: number; body: string; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers: { host } }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode!, body, headers: res.headers }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("serves the dashboard and its data", async () => {
  const page = await get("/");
  assert.equal(page.status, 200);
  assert.match(page.body, /<title>usageglass<\/title>/);
  assert.equal(page.headers["x-content-type-options"], "nosniff");
  const v = JSON.parse((await get("/api/version")).body);
  assert.equal(v.v, store.version);
  const data = JSON.parse((await get("/api/data", `localhost:${port}`)).body);
  assert.equal(data.demo, true);
  assert.ok(data.records.length > 100);
});

test("payload indices are consistent", async () => {
  const d = JSON.parse((await get("/api/data")).body);
  for (const r of d.records) {
    assert.equal(r.length, 18);
    assert.ok(r[17] === -1 || d.branches[r[17]] !== undefined);
    assert.ok(r[14] === -1 || d.prompts[r[14]] !== undefined);
    assert.ok(d.models[r[1]] !== undefined && d.projects[r[2]] !== undefined && d.tools[r[12]] !== undefined);
  }
  assert.deepEqual(d.tools.map((t: { id: string }) => t.id).sort(), ["claude", "codex", "gemini"]);
  assert.deepEqual(d.tools.map((t: { label: string }) => t.label).sort(), ["Claude Code", "Codex", "Gemini CLI"]);
  for (let i = 1; i < d.records.length; i++) assert.ok(d.records[i][0] >= d.records[i - 1][0], "sorted by time");
});

test("rejects other Host headers (DNS rebinding), other methods, and unknown paths", async () => {
  assert.equal((await get("/api/data", "evil.example.com")).status, 403);
  assert.equal((await get("/api/data", `evil.example.com:${port}`)).status, 403);
  assert.equal((await get("/api/data", undefined, "POST")).status, 405);
  assert.equal((await get("/nope")).status, 404);
  assert.equal(isLoopbackHost("[::1]:8765", 8765), true);
  assert.equal(isLoopbackHost("127.0.0.1:9999", 8765), false);
  assert.equal(isLoopbackHost(undefined, 8765), false);
});
