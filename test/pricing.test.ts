import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { loadPriceFile, Pricing } from "../src/pricing.js";
import { fakeHome, write } from "./helpers.js";

const zero = { inp: 0, cw5: 0, cw1: 0, cr: 0, out: 0 };
const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-12, `${a} != ${b}`);

test("prices every Anthropic token type, including 1-hour cache writes at 2x input", () => {
  const p = new Pricing();
  // Opus 5.5: $4 in, $20 out; 1h write = $8
  const { usd, priced } = p.cost("claude-opus-5-5", { ...zero, inp: 10, cw1: 1000, out: 500 });
  assert.equal(priced, true);
  close(usd, (10 * 4 + 1000 * 8 + 500 * 20) / 1e6);
  // 5m write = 1.25x input, cache read at the model's own rate ($0.20 on Opus 5.5)
  close(p.cost("claude-opus-5-5", { ...zero, cw5: 1e6, cr: 1e6 }).usd, 4 * 1.25 + 0.2);
});

test("matches the longest model-id prefix", () => {
  const p = new Pricing();
  assert.equal(p.rate("claude-opus-5-5")![0], 4);
  assert.equal(p.rate("claude-opus-5")![0], 5);
  assert.equal(p.rate("claude-opus-4-1-20250805")![0], 15);
  assert.equal(p.rate("claude-opus-4-6")![0], 5);
  assert.equal(p.rate("claude-sonnet-4-6[1m]")![0], 3);
  assert.equal(p.rate("CLAUDE-SONNET-5-5")![0], 2);
});

test("applies fast mode and the Haiku 5.5 long-prompt tier", () => {
  const p = new Pricing();
  close(p.cost("claude-opus-5-5", { ...zero, out: 1e6, fast: true }).usd, 40);
  close(p.cost("claude-haiku-5-5", { ...zero, inp: 100_000, out: 1e6 }).usd, 0.01 + 0.5);
  close(p.cost("claude-haiku-5-5", { ...zero, inp: 100_001, out: 1e6 }).usd, (100_001 * 0.1 + 1e6 * 0.5) / 1e6 * 5);
});

test("unknown models are unpriced, not guessed", () => {
  assert.deepEqual(new Pricing().cost("gpt-6.1-sol", { ...zero, out: 1000 }), { usd: 0, priced: false });
});

test("price overrides add models; cache rates default to input; _keys are ignored", () => {
  const p = new Pricing({ _comment: "x", "gpt-6": { input: 1, output: 8 }, "gpt-6-luna": { input: 0.5, output: 4, cache_read: 0.05 } });
  assert.deepEqual(p.rate("gpt-6.1-sol"), [1, 8, 1, 1, 1]);
  assert.deepEqual(p.rate("gpt-6-luna"), [0.5, 4, 0.05, 0.5, 0.5]);
  assert.throws(() => new Pricing({ bad: { input: "1", output: 2 } }), /input must be a non-negative number/);
});

test("price file: missing is empty, malformed is a clear error", () => {
  const home = fakeHome();
  assert.deepEqual(loadPriceFile(join(home, "nope.json")), {});
  write(join(home, "bad.json"), "{ not json");
  assert.throws(() => loadPriceFile(join(home, "bad.json")), /not valid JSON/);
  write(join(home, "arr.json"), "[]");
  assert.throws(() => loadPriceFile(join(home, "arr.json")), /JSON object/);
});
