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
  assert.deepEqual(new Pricing().cost("some-new-model-9", { ...zero, out: 1000 }), { usd: 0, priced: false });
  assert.equal(new Pricing().rate("gpt-7"), null);
});

test("OpenAI: cached input and 30-minute writes at their own rates; long-context rates above 272K", () => {
  const p = new Pricing();
  // gpt-6.1-sol short: $2 in, $10 out, $0.10 cached, $2.50 write
  close(p.cost("gpt-6.1-sol", { ...zero, inp: 100_000, cr: 100_000, cw5: 50_000, out: 1e6 }).usd, (100_000 * 2 + 100_000 * 0.1 + 50_000 * 2.5 + 1e6 * 10) / 1e6);
  // exactly 272K prompt tokens is still short context; one more is long ($4 / $15 / $0.20)
  close(p.cost("gpt-6.1-sol", { ...zero, inp: 72_000, cr: 200_000, out: 1000 }).usd, (72_000 * 2 + 200_000 * 0.1 + 1000 * 10) / 1e6);
  close(p.cost("gpt-6.1-sol", { ...zero, inp: 72_001, cr: 200_000, out: 1000 }).usd, (72_001 * 4 + 200_000 * 0.2 + 1000 * 15) / 1e6);
  // gpt-6-sol's cached rate differs from gpt-6.1-sol's: the prefix match must not mix them up
  assert.equal(p.rate("gpt-6-sol")![2], 0.2);
  assert.equal(p.rate("gpt-6.1-sol")![2], 0.1);
  assert.equal(p.rate("gpt-6-luna")![0], 0.1);
});

test("Gemini: tiered above 200K, and price changes take effect by date", () => {
  const p = new Pricing();
  close(p.cost("gemini-2.5-pro", { ...zero, inp: 100_000, cr: 100_000, out: 1000 }).usd, (100_000 * 1.25 + 100_000 * 0.125 + 1000 * 10) / 1e6);
  close(p.cost("gemini-2.5-pro", { ...zero, inp: 100_001, cr: 100_000, out: 1000 }).usd, (100_001 * 2.5 + 100_000 * 0.25 + 1000 * 15) / 1e6);
  const dec = Date.UTC(2026, 11, 31, 23), jan = Date.UTC(2027, 0, 1);
  close(p.cost("gemini-3.8-flash", { ...zero, t: dec, inp: 1e6 }).usd, 0.75);
  close(p.cost("gemini-3.8-flash", { ...zero, t: jan, inp: 1e6 }).usd, 1.5);
  assert.equal(p.rate("gemini-3-flash-preview")![1], 3);
});

test("an override replaces a built-in price entirely", () => {
  const p = new Pricing({ "gpt-6.1-sol": { input: 1, output: 2 } });
  close(p.cost("gpt-6.1-sol", { ...zero, inp: 500_000, out: 1e6 }).usd, 0.5 + 2); // no long-context tier any more
});

test("price overrides add models; cache rates default to input; _keys are ignored", () => {
  const p = new Pricing({ _comment: "x", "acme": { input: 1, output: 8 }, "gpt-6-luna": { input: 0.5, output: 4, cache_read: 0.05 } });
  assert.deepEqual(p.rate("acme-coder-2"), [1, 8, 1, 1, 1]);
  assert.deepEqual(p.rate("gpt-6-luna"), [0.5, 4, 0.05, 0.5, 0.5]);
  assert.equal(p.rate("_comment"), null);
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
