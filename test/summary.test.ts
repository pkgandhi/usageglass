import assert from "node:assert/strict";
import { test } from "node:test";
import { alertsFor, Notifier, type Alert } from "../src/notify.js";
import { Pricing } from "../src/pricing.js";
import { statusline } from "../src/statusline.js";
import { classifyCache, CACHE, Store, type Rec } from "../src/store.js";
import { summarize, type SummaryRecord } from "../src/summary.js";

const H = 36e5, MIN = 6e4;
const NOW = Date.parse("2026-12-01T15:00:00Z");
const labels = new Map([["claude", "Claude Code"], ["codex", "Codex"]]);
const snap = (seen: number, used: number, resets: number, minutes = 300) => ({ seen, plan: null, windows: [{ label: minutes === 300 ? "5-hour" : "Weekly", used, minutes, resets }] });
const rec = (t: number, usd: number, tool = "claude"): SummaryRecord => ({ t, tool, usd, inp: 1, cw5: 0, cw1: 0, cr: 0, out: 1 });
const base = { records: [] as SummaryRecord[], limits: {}, history: {}, budgets: { block: null, weekly: null }, labels, now: NOW };

test("forecast for a reported 5-hour window uses the last hour's pace, and only if it hits before the reset", () => {
  const resets = NOW + 2 * H;
  const history = { codex: [snap(NOW - 3 * H, 5, resets), snap(NOW - 40 * MIN, 30, resets), snap(NOW, 50, resets)] };
  // Last 40 min: +20 points -> 0.5/min -> 50 more points in 100 min, before the reset in 120.
  const s = summarize({ ...base, limits: { codex: snap(NOW, 50, resets) }, history });
  assert.equal(s.limits[0]!.hitAt, NOW + 100 * MIN);
  // Same pace, but the window resets first: no forecast.
  const late = summarize({ ...base, limits: { codex: snap(NOW, 50, NOW + 90 * MIN) }, history: { codex: [snap(NOW - 40 * MIN, 30, NOW + 90 * MIN)] } });
  assert.equal(late.limits[0]!.hitAt, null);
  // Readings only 5 minutes apart are too little to go on.
  const thin = summarize({ ...base, limits: { codex: snap(NOW, 50, resets) }, history: { codex: [snap(NOW - 5 * MIN, 30, resets)] } });
  assert.equal(thin.limits[0]!.hitAt, null);
  // Readings from a previous window (different reset) are ignored.
  const other = summarize({ ...base, limits: { codex: snap(NOW, 50, resets) }, history: { codex: [snap(NOW - 40 * MIN, 10, resets - 5 * H)] } });
  assert.equal(other.limits[0]!.hitAt, null);
});

test("forecast for a weekly window uses the average since the window began, not a burst", () => {
  const resets = NOW + 4 * 24 * H; // began 3 days ago
  const history = { codex: [snap(NOW - 30 * MIN, 20, resets, 10080)] }; // a burst: +10 points in 30 min
  const s = summarize({ ...base, limits: { codex: snap(NOW, 30, resets, 10080) }, history });
  assert.equal(s.limits[0]!.hitAt, null); // 30% in 3 days -> 100% in 10 days: after the reset
  const heavy = summarize({ ...base, limits: { codex: snap(NOW, 60, resets, 10080) }, history: {} });
  assert.equal(heavy.limits[0]!.hitAt, NOW + 2 * 24 * H); // 60% in 3 days -> 40% more in 2 days
});

test("claude 5-hour estimate: current window, budget forecast, and the busiest window as a reference", () => {
  const start = Date.parse("2026-12-01T13:00:00Z");
  const records = [rec(NOW - 30 * H, 9), rec(start + 10 * MIN, 2), rec(start + 70 * MIN, 4)];
  const s = summarize({ ...base, records, budgets: { block: 10, weekly: 50 } });
  const five = s.limits.find((l) => l.label === "5-hour (est.)")!;
  assert.equal(five.value, 6);
  assert.equal(five.start, start);
  assert.equal(five.resetsAt, start + 5 * H);
  // $6 over the 70 minutes since the window began -> $4 more in ~46.7 min.
  assert.equal(five.hitAt, Math.round(start + 70 * MIN + 4 / (6 / (70 * MIN))));
  assert.equal(s.limits.find((l) => l.label === "7-day (est.)")!.value, 15); // includes the window 30 hours ago
  // Without a budget the reference is the busiest earlier window, and there is no forecast.
  const ref = summarize({ ...base, records }).limits.find((l) => l.label === "5-hour (est.)")!;
  assert.deepEqual([ref.cap, ref.capKind, ref.hitAt], [9, "peak", null]);
  // After the window ends, nothing is active.
  const later = summarize({ ...base, records, now: start + 5 * H + 1 }).limits[0]!;
  assert.deepEqual([later.value, later.resetsAt], [0, null]);
});

test("today and 7-day totals use local midnight and a rolling week", () => {
  const midnight = new Date(NOW);
  midnight.setHours(0, 0, 0, 0);
  const s = summarize({ ...base, records: [rec(midnight.getTime() - 1, 1), rec(midnight.getTime(), 2), rec(NOW - 8 * 24 * H, 4)] });
  assert.deepEqual([s.today.usd, s.today.requests, s.week.usd], [2, 1, 3]);
});

test("alerts: thresholds and forecasts fire once per window; a new window can alert again", () => {
  const resets = NOW + 2 * H;
  const at = (used: number, r = resets) => summarize({ ...base, limits: { codex: snap(NOW, used, r) }, history: { codex: [snap(NOW - 40 * MIN, used - 20, r)] } });
  const sent: Alert[] = [];
  const n = new Notifier((a) => sent.push(a));
  n.check(at(50), NOW); // on pace (0.5/min, 100 min) before the reset
  assert.deepEqual(sent.map((a) => a.key.split("|").pop()), ["forecast"]);
  n.check(at(55), NOW); // still the same window: nothing new
  n.check(at(82), NOW); // crosses 80%
  n.check(at(96), NOW); // crosses 95%
  n.check(at(97), NOW);
  assert.deepEqual(sent.map((a) => a.key.split("|").pop()), ["forecast", "0.8", "0.95"]);
  assert.match(sent[2]!.title, /Codex 5-hour: 96% used/);
  n.check(at(85, resets + 5 * H), NOW); // the next window
  assert.equal(sent.length, 4);
  // An estimate against the busiest past window is a reference, not a limit: never alerts.
  const ref = summarize({ ...base, records: [rec(NOW - 30 * H, 1), rec(NOW - 10 * MIN, 5)] });
  assert.deepEqual(alertsFor(ref, NOW), []);
  // An expired window doesn't alert.
  assert.deepEqual(alertsFor(at(99, NOW - 1), NOW), []);
});

test("statusline: session cost, limits with forecast, budget and today", () => {
  const start = Date.parse("2026-12-01T13:00:00Z");
  const resets = NOW + 2 * H;
  const s = summarize({
    ...base, records: [rec(start + 10 * MIN, 2), rec(start + 70 * MIN, 4)], budgets: { block: 20, weekly: null },
    limits: { codex: snap(NOW, 50, resets) }, history: { codex: [snap(NOW - 40 * MIN, 30, resets)] },
  });
  assert.equal(statusline({ summary: s, now: NOW, sessionUsd: 1.234 }),
    "session $1.23 · Codex 5h 50% full in ~1h 40m · 5h $6.00/$20 (30%) full in ~1h 53m · today $6.00");
  // Under budget at this pace: shows when the window resets instead.
  const calm = summarize({ ...base, records: [rec(start + 10 * MIN, 1), rec(start + 70 * MIN, 1)], budgets: { block: 20, weekly: null } });
  assert.equal(statusline({ summary: calm, now: NOW }), "5h $2.00/$20 (10%) resets 3h 0m · today $2.00");
  assert.equal(statusline({ summary: summarize(base), now: NOW }), "today $0");
});

test("cache: first write, normal growth, rewrite after expiry, rewrite within the lifetime", () => {
  const r = (t: number, cr: number, cw1: number, extra: Partial<Rec> = {}): Rec => ({
    key: String(t), t, model: "m", project: "p", session: "s", inp: 5, cw5: 0, cw1, cr, out: 10, think: 0, tool: "claude", usd: 0, priced: true, ...extra,
  });
  const rows = [
    r(0, 0, 10_000),               // first in thread
    r(60e3, 10_000, 800),          // read it all back, wrote the new turn
    r(120e3, 10_800, 0),           // no writes
    r(120e3 + 2 * H, 0, 11_000),   // after 2 h (> 1 h lifetime): expired
    r(120e3 + 2 * H + MIN, 0, 11_500), // a minute later, nothing read back: prefix changed
    r(130e3, 0, 4000, { thread: "agent-1" }), // a subagent is its own thread
  ].sort((a, b) => a.t - b.t);
  const k = classifyCache(rows);
  assert.deepEqual(rows.map((x) => k.get(x) ?? CACHE.NONE), [CACHE.START, CACHE.NEW, CACHE.NONE, CACHE.START, CACHE.BREAK, CACHE.MISS]);
  // 5-minute cache writes expire after 5 minutes.
  const five = [r(0, 0, 0, { cw5: 9000 }), r(6 * MIN, 0, 0, { cw5: 9000 })];
  assert.equal(classifyCache(five).get(five[1]!), CACHE.BREAK);
});

test("/api/summary data comes from the store, with limit history kept for forecasts", () => {
  const s = new Store({ adapters: [], pricing: new Pricing(), host: { home: "/x", env: {} }, budgets: { block: 20, weekly: null } });
  const resets = Math.floor((NOW + 2 * H) / 1000);
  s.noteLimits("codex", NOW - 40 * MIN, { primary: { used_percent: 30, window_minutes: 300, resets_at: resets } });
  s.noteLimits("codex", NOW, { primary: { used_percent: 50, window_minutes: 300, resets_at: resets } });
  s.noteLimits("codex", NOW - 90 * MIN, { primary: { used_percent: 10, window_minutes: 300, resets_at: resets } }); // out of order
  assert.equal(s.limits.codex!.windows[0]!.used, 50); // latest wins
  assert.equal(s.limitHistory.codex!.length, 3);
  assert.equal(s.summary(NOW).limits[0]!.hitAt, NOW + 100 * MIN);
});
