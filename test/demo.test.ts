import assert from "node:assert/strict";
import { test } from "node:test";
import { loadDemo } from "../src/demo.js";
import { Pricing } from "../src/pricing.js";
import { Store } from "../src/store.js";

const make = () => new Store({ adapters: [], pricing: new Pricing(), host: { home: "/nonexistent", env: {} }, demo: true });

test("demo data is deterministic, covers all three tools, and is never in the future", () => {
  const now = Date.parse("2026-12-01T15:30:00Z");
  const a = make(), b = make();
  loadDemo(a, now);
  loadDemo(b, now);
  assert.equal(a.json, b.json);
  const all = [...a.records.values()];
  assert.ok(all.length > 300);
  assert.deepEqual([...new Set(all.map((r) => r.tool))].sort(), ["claude", "codex", "gemini"]);
  assert.ok(all.every((r) => r.t <= now && r.t > now - 31 * 864e5));
  assert.ok(all.filter((r) => r.tool === "claude").every((r) => r.priced && r.usd > 0));
  assert.equal(a.limits.codex!.windows.length, 2);
});
