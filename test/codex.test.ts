import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { fakeHome, jsonl, recs, storeFor, write } from "./helpers.js";

const meta = { timestamp: "2026-11-10T22:43:34Z", type: "session_meta", payload: { id: "s1", cwd: "/work/api" } };
const ctx = (model: string) => ({ timestamp: "2026-11-10T22:43:35Z", type: "turn_context", payload: { model, cwd: "/work/api" } });
const usage = (input: number, cached: number, output: number, reasoning = 0) => ({
  input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: output, reasoning_output_tokens: reasoning, total_tokens: input + output,
});
const record = (id: string, u: object, ts = "2026-11-10T22:43:37Z") => ({ timestamp: ts, type: "token_usage_record", payload: { response_id: id, usage: u } });
const count = (last: object | null, total: number, rl?: object, ts = "2026-11-10T22:43:38Z") => ({
  timestamp: ts, type: "event_msg",
  payload: { type: "token_count", info: last ? { total_token_usage: { total_tokens: total }, last_token_usage: last } : null, rate_limits: rl },
});
const limits = (used: number, resetsAt: number) => ({
  plan_type: "plus",
  primary: { used_percent: used, window_minutes: 300, resets_at: resetsAt },
  secondary: { used_percent: 6, window_minutes: 10080, resets_at: resetsAt + 1000 },
});

test("one record per response; cached input is split out; reasoning is part of output", () => {
  const home = fakeHome();
  const u1 = usage(14847, 11392, 33);
  const u2 = usage(21172, 20224, 425, 300);
  write(join(home, ".codex/sessions/2026/11/10/rollout-a.jsonl"), jsonl(
    meta, ctx("gpt-6-luna"),
    record("r1", u1), count(u1, 14880, limits(40, 1794357477)),
    ctx("gpt-6.1-sol"),
    record("r2", u2), count(u2, 36477, limits(41, 1794357477)),
  ));
  const s = storeFor(home);
  s.scan();
  const r = recs(s, "codex");
  assert.equal(r.length, 2, "token_count events are not double counted");
  assert.deepEqual(
    r.map((x) => [x.model, x.project, x.inp, x.cr, x.out, x.think, x.priced]),
    [["gpt-6-luna", "api", 14847 - 11392, 11392, 33, 0, false], ["gpt-6.1-sol", "api", 21172 - 20224, 20224, 425, 300, false]],
  );
  assert.equal(s.limits.codex!.windows[0]!.used, 41);
  assert.equal(s.limits.codex!.windows[0]!.label, "5-hour");
  assert.equal(s.limits.codex!.windows[1]!.label, "Weekly");
  assert.equal(s.limits.codex!.windows[0]!.resets, 1794357477 * 1000);
  assert.equal(s.limits.codex!.plan, "plus");
});

test("older logs without per-response records fall back to token_count, de-duplicated", () => {
  const home = fakeHome();
  const a = usage(1000, 400, 100, 30);
  write(join(home, ".codex/sessions/old.jsonl"), jsonl(
    meta, ctx("gpt-5-codex"),
    count(null, 0, limits(5, 1794430000)),
    count(a, 1100), count(a, 1100),
    count(usage(2000, 1500, 200), 3300),
  ));
  const s = storeFor(home);
  s.scan();
  assert.deepEqual(recs(s).map((x) => [x.inp, x.cr, x.out, x.think]), [[600, 400, 100, 30], [500, 1500, 200, 0]]);
});

test("keeps the most recent rate-limit snapshot whatever order files are read in", () => {
  const home = fakeHome();
  write(join(home, ".codex/sessions/b-new.jsonl"), jsonl(count(null, 0, limits(70, 1), "2026-11-20T00:00:00Z")));
  write(join(home, ".codex/archived_sessions/a-old.jsonl"), jsonl(count(null, 0, limits(10, 1), "2026-11-01T00:00:00Z")));
  const s = storeFor(home);
  s.scan();
  assert.equal(s.limits.codex!.windows[0]!.used, 70);
});

test("CODEX_HOME overrides the default location", () => {
  const home = fakeHome();
  write(join(home, "elsewhere/sessions/x.jsonl"), jsonl(meta, ctx("gpt-6-luna"), record("r9", usage(10, 0, 1))));
  const s = storeFor(home, { CODEX_HOME: join(home, "elsewhere") });
  s.scan();
  assert.equal(recs(s).length, 1);
});
