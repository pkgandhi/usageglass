import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { contextWindow } from "../src/context.js";
import { parsePlanArg, PLANS } from "../src/plans.js";
import { buildReport, formatReport, parseWhen } from "../src/report.js";
import type { Rec } from "../src/store.js";
import { fakeHome, jsonl, recs, storeFor, write } from "./helpers.js";

test("context windows: current Claude models 1M, older 200K, [1m] variants 1M, unknown none", () => {
  assert.equal(contextWindow("claude-opus-5-5"), 1_000_000);
  assert.equal(contextWindow("claude-haiku-4-5-20251001"), 200_000);
  assert.equal(contextWindow("claude-sonnet-4-5"), 200_000);
  assert.equal(contextWindow("claude-sonnet-4-6"), 1_000_000);
  assert.equal(contextWindow("mystery-model"), undefined);
  const home = fakeHome();
  const line = (model: string, id: string) => ({ type: "assistant", timestamp: "2026-12-01T12:00:00Z", sessionId: "c", cwd: "/w/app", gitBranch: "feat/x",
    message: { id, model, usage: { input_tokens: 1, output_tokens: 1 } } });
  write(join(home, ".claude/projects/-w-app/c.jsonl"), jsonl(line("claude-sonnet-4-5[1m]", "a"), line("claude-sonnet-4-5", "b"),
    { ...line("claude-opus-5-5", "c"), gitBranch: "HEAD" }));
  const s = storeFor(home);
  s.scan();
  assert.deepEqual(recs(s).map((r) => [r.model, r.window, r.branch]), [
    ["claude-sonnet-4-5", 1_000_000, "feat/x"], ["claude-sonnet-4-5", 200_000, "feat/x"], ["claude-opus-5-5", 1_000_000, undefined]]);
});

test("compactions are read from Claude Code and Codex logs and listed per session", () => {
  const home = fakeHome();
  write(join(home, ".claude/projects/-w-app/c.jsonl"), jsonl(
    { type: "assistant", timestamp: "2026-12-01T12:00:00Z", sessionId: "c1", cwd: "/w/app", message: { id: "m", model: "claude-opus-5-5", usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: "system", subtype: "compact_boundary", timestamp: "2026-12-01T12:05:00Z", sessionId: "c1", cwd: "/w/app", compactMetadata: { trigger: "auto", preTokens: 412000 } },
  ));
  write(join(home, ".codex/sessions/2026/12/01/rollout-x.jsonl"), jsonl(
    { timestamp: "2026-12-01T10:00:00Z", type: "session_meta", payload: { id: "x1", cwd: "/w/api", context_window: 400000, git: { branch: "main" } } },
    { timestamp: "2026-12-01T10:00:01Z", type: "turn_context", payload: { model: "gpt-6.1-sol" } },
    { timestamp: "2026-12-01T10:00:02Z", type: "token_usage_record", payload: { response_id: "r1", usage: { input_tokens: 10, output_tokens: 1 } } },
    { timestamp: "2026-12-01T10:30:00Z", type: "compacted", payload: { message: "summary" } },
  ));
  const s = storeFor(home);
  s.scan();
  const d = JSON.parse(s.json);
  assert.equal(d.compactions.length, 2);
  const claude = d.compactions.find((c: number[]) => c[2] === 412000);
  assert.ok(claude);
  const codex = recs(s, "codex")[0]!;
  assert.deepEqual([codex.window, codex.branch], [400000, "main"]);
  assert.equal(d.records[0].length, 18);
});

test("plans: by short name, full id or amount; unknown names and tools are errors", () => {
  const tools = ["claude", "codex", "gemini"];
  assert.deepEqual(parsePlanArg("claude=max, codex=plus ,gemini=google-ai-pro", tools), {
    claude: { id: "claude-max", usd: 100 }, codex: { id: "chatgpt-plus", usd: 20 }, gemini: { id: "google-ai-pro", usd: 19.99 },
  });
  assert.deepEqual(parsePlanArg("codex=$25", tools), { codex: { id: "custom", usd: 25 } });
  assert.throws(() => parsePlanArg("claude=platinum", tools), /unknown claude plan "platinum"/);
  assert.throws(() => parsePlanArg("cursor=20", tools), /tool=plan pairs/);
  assert.ok(PLANS.every((p) => p.usd > 0 && p.source));
});

test("a Codex plan type in the logs selects the matching plan unless --plan says otherwise", async () => {
  const home = fakeHome();
  write(join(home, ".codex/sessions/2026/12/01/rollout-y.jsonl"), jsonl(
    { timestamp: "2026-12-01T10:00:00Z", type: "event_msg", payload: { type: "token_count", info: null, rate_limits: { plan_type: "plus", primary: { used_percent: 5, window_minutes: 300, resets_at: 1796200000 } } } },
  ));
  const s = storeFor(home);
  s.scan();
  assert.deepEqual(JSON.parse(s.json).plans.codex, { id: "chatgpt-plus", usd: 20, detected: true });
  const { Store } = await import("../src/store.js");
  const { Pricing } = await import("../src/pricing.js");
  const { ADAPTERS } = await import("../src/adapters/index.js");
  const s2 = new Store({ adapters: ADAPTERS, pricing: new Pricing(), host: { home, env: {} }, plans: { codex: { id: "custom", usd: 30 } } });
  s2.scan();
  assert.deepEqual(JSON.parse(s2.json).plans.codex, { id: "custom", usd: 30 });
});

// ---------------------------------------------------------------- report
const rec = (t: string, extra: Partial<Rec>): Rec => ({
  key: t + Math.random(), t: new Date(t).getTime(), model: "m1", project: "app", session: "claude:s1", inp: 10, cw5: 5, cw1: 0, cr: 100, out: 20, think: 3,
  tool: "claude", usd: 1, priced: true, ...extra,
});

test("report: groups, sorts, counts distinct prompts, and filters by time and harness", () => {
  const rows = [
    rec("2026-11-02T10:00:00", { prompt: "p1" }), rec("2026-11-02T11:00:00", { prompt: "p1", usd: 2 }),
    rec("2026-11-03T09:00:00", { prompt: "p2", model: "m2", usd: 5, branch: "feat/a" }),
    rec("2026-11-03T09:30:00", { tool: "codex", usd: 0, priced: false }),
    rec("2026-11-01T09:00:00", { usd: 0.5 }), // a Sunday: belongs to the week starting Mon Oct 26
    rec("2026-11-09T09:00:00", { usd: 7 }), // outside the range
  ];
  const from = new Date("2026-11-01T00:00:00").getTime(), to = new Date("2026-11-05T00:00:00").getTime();
  const byDay = buildReport(rows, { by: "day", from, to });
  assert.deepEqual(byDay.map((r) => [r.key, r.requests, r.prompts, r.cost_usd, r.unpriced]), [["2026-11-01", 1, 0, 0.5, 0], ["2026-11-02", 2, 1, 3, 0], ["2026-11-03", 2, 1, 5, 1]]);
  assert.deepEqual(byDay[1]!.cache_write + byDay[1]!.input + byDay[1]!.cache_read, 230);
  const byModel = buildReport(rows, { by: "model", from, to });
  assert.deepEqual(byModel.map((r) => r.key), ["m2", "m1"]); // by cost
  assert.deepEqual(buildReport(rows, { by: "branch", from, to, tool: "claude" }).map((r) => [r.key, r.requests]), [["feat/a", 1], ["(none)", 3]]);
  assert.deepEqual(buildReport(rows, { by: "week", from, to }).map((r) => r.key), ["2026-10-26", "2026-11-02"]); // weeks start Monday
});

test("report: CSV quotes fields and neutralizes spreadsheet formulas; JSON has totals; table marks unpriced", () => {
  const rows = buildReport([rec("2026-11-02T10:00:00", { project: 'a,"b"' }), rec("2026-11-02T10:00:00", { project: "=cmd()", priced: false, usd: 0 })],
    { by: "project", from: 0, to: Infinity });
  const csv = formatReport(rows, "csv", "project").split("\n");
  assert.equal(csv[0], "project,requests,prompts,input,cache_write,cache_read,output,reasoning,cost_usd,unpriced");
  assert.ok(csv.includes('"a,""b""",1,0,10,5,100,20,3,1,0'));
  assert.ok(csv.some((l) => l.startsWith("'=cmd()")));
  const json = JSON.parse(formatReport(rows, "json", "project"));
  assert.equal(json.total.requests, 2);
  assert.match(formatReport(rows, "table", "project"), /\$0\.00\*[\s\S]*no known price/);
  assert.equal(formatReport([], "table", "day"), "No usage in this period.\n");
});

test("report: --since/--until parsing", () => {
  const now = Date.parse("2026-12-02T12:00:00Z");
  assert.equal(parseWhen("30d", now), now - 30 * 864e5);
  assert.equal(parseWhen("12h", now), now - 12 * 36e5);
  assert.equal(parseWhen("2w", now), now - 14 * 864e5);
  assert.equal(parseWhen("2026-11-01", now), new Date(2026, 10, 1).getTime());
  assert.equal(parseWhen("2026-02-30", now), null);
  assert.equal(parseWhen("yesterday", now), null);
  assert.equal(parseWhen("2026-11-01T08:00:00Z", now), Date.parse("2026-11-01T08:00:00Z"));
});
