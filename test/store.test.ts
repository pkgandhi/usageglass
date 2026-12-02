import assert from "node:assert/strict";
import { test } from "node:test";
import { Pricing } from "../src/pricing.js";
import { Store } from "../src/store.js";
import type { UsageEvent } from "../src/types.js";

const make = () => new Store({ adapters: [], pricing: new Pricing(), host: { home: "/nonexistent", env: {} } });
const ev = (out: number): UsageEvent => ({ key: "k1", t: 1, model: "claude-opus-5-5", project: "p", session: "s", inp: 1, cw5: 0, cw1: 0, cr: 0, out, think: 0 });

test("a re-emitted response keeps its largest output, and an identical repeat is not a change", () => {
  const s = make();
  s.commit();
  s.emit("claude", ev(500));
  assert.equal(s.commit(), true);
  s.emit("claude", ev(5)); // an earlier, partial copy of the same response arriving late
  assert.equal(s.records.get("k1")!.out, 500);
  assert.equal(s.commit(), false, "nothing changed, so the payload version must not bump");
  s.emit("claude", ev(500));
  assert.equal(s.commit(), false);
  s.emit("claude", ev(900));
  assert.equal(s.commit(), true);
  assert.equal(s.records.get("k1")!.out, 900);
});

test("unpriced models are tracked and the payload version only moves on change", () => {
  const s = make();
  s.commit();
  const v = s.version;
  s.emit("codex", { ...ev(10), key: "x", model: "acme-model-1" });
  s.commit();
  assert.equal(s.version, v + 1);
  assert.deepEqual([...s.unpriced], ["acme-model-1"]);
  assert.deepEqual(JSON.parse(s.json).unpriced, ["acme-model-1"]);
});
