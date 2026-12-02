import type { LimitSnapshot, RateWindow } from "./types.js";

/** The fields of a stored record that summaries need. */
export interface SummaryRecord {
  t: number;
  tool: string;
  usd: number;
  inp: number;
  cw5: number;
  cw1: number;
  cr: number;
  out: number;
}

export interface LimitRow {
  tool: string;
  toolLabel: string;
  /** "5-hour", "Weekly", "5-hour (est.)", "7-day (est.)" */
  label: string;
  /** reported = the harness's own figure; estimate = computed from local logs. */
  kind: "reported" | "estimate";
  /** Percent used (reported) or USD spent (estimate). */
  value: number;
  /** 100 for reported; the user's budget or their busiest past window for estimates; null if none. */
  cap: number | null;
  capKind: "percent" | "budget" | "peak" | null;
  /** Epoch ms the window started (estimates). */
  start: number | null;
  /** Epoch ms the window resets, if known. */
  resetsAt: number | null;
  /** Epoch ms of the data the row is based on. */
  asOf: number;
  /** Forecast: epoch ms when `value` reaches `cap` at the current pace, if that is before the reset. */
  hitAt: number | null;
}

export interface Summary {
  generated: number;
  today: { usd: number; tokens: number; requests: number };
  week: { usd: number };
  limits: LimitRow[];
}

export interface SummaryInput {
  records: SummaryRecord[];
  limits: Record<string, LimitSnapshot>;
  history: Record<string, LimitSnapshot[]>;
  budgets: { block: number | null; weekly: number | null };
  labels: Map<string, string>;
  now: number;
}

const HOUR = 36e5;
const BLOCK = 5 * HOUR;
/** Minimum span of observations before we trust a pace enough to forecast. */
const MIN_PACE_SPAN = 10 * 60e3;
/** Short windows are forecast from the pace over this recent span. */
const RECENT = 60 * 60e3;

/**
 * Percent per ms for a reported window. Windows of up to a day use the recent pace (readings from
 * the last hour), so a burst shows up; longer windows use the average since the window began, so
 * an hour of heavy use doesn't predict a full week. Null when there isn't enough to go on.
 */
function reportedPace(w: RateWindow, seen: number, earlier: { seen: number; used: number }[]): number | null {
  if (w.minutes > 0 && w.minutes <= 1440) {
    const first = earlier.find((h) => h.seen >= seen - RECENT);
    if (first && seen - first.seen >= MIN_PACE_SPAN) return (w.used - first.used) / (seen - first.seen);
  }
  if (w.resets !== null && w.minutes > 0) {
    const start = w.resets - w.minutes * 60e3;
    if (seen - start >= MIN_PACE_SPAN) return w.used / (seen - start);
  }
  return null;
}

/** Claude-style 5-hour windows: start at the hour of the first request, last 5 hours. */
export function fiveHourBlocks<T extends { t: number; usd: number }>(sorted: T[]): { start: number; end: number; usd: number; n: number; last: number }[] {
  const out: { start: number; end: number; usd: number; n: number; last: number }[] = [];
  let b: (typeof out)[number] | undefined;
  for (const r of sorted) {
    if (!b || r.t >= b.end) {
      const start = Math.floor(r.t / HOUR) * HOUR;
      b = { start, end: start + BLOCK, usd: 0, n: 0, last: r.t };
      out.push(b);
    }
    b.usd += r.usd;
    b.n++;
    b.last = r.t;
  }
  return out;
}

export function summarize(input: SummaryInput): Summary {
  const { records, now } = input;
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  const today = { usd: 0, tokens: 0, requests: 0 };
  let week = 0;
  for (const r of records) {
    if (r.t >= day.getTime()) {
      today.usd += r.usd;
      today.tokens += r.inp + r.cw5 + r.cw1 + r.cr + r.out;
      today.requests++;
    }
    if (r.t >= now - 7 * 864e5) week += r.usd;
  }
  const label = (tool: string) => input.labels.get(tool) ?? tool;
  const limits: LimitRow[] = [];

  // Reported limits (Codex logs its plan windows), with a forecast from recent snapshots.
  for (const [tool, snap] of Object.entries(input.limits)) {
    const hist = (input.history[tool] ?? []).slice().sort((a, b) => a.seen - b.seen);
    for (const w of snap.windows) {
      // Earlier readings of this same window period (same reset time).
      const earlier: { seen: number; used: number }[] = [];
      for (const h of hist) {
        const x = h.windows.find((y) => y.label === w.label && y.resets === w.resets);
        if (x && h.seen < snap.seen) earlier.push({ seen: h.seen, used: x.used });
      }
      const pace = reportedPace(w, snap.seen, earlier);
      let hitAt: number | null = null;
      if (pace && pace > 0 && w.used < 100 && (w.resets === null || w.resets > now)) {
        const at = snap.seen + (100 - w.used) / pace;
        if (w.resets === null || at < w.resets) hitAt = Math.round(at);
      }
      limits.push({
        tool, toolLabel: label(tool), label: w.label, kind: "reported", value: w.used, cap: 100, capKind: "percent",
        start: null, resetsAt: w.resets, asOf: snap.seen, hitAt,
      });
    }
  }

  // Claude Code doesn't log plan limits: estimate the current 5-hour window from its own usage.
  const claude = records.filter((r) => r.tool === "claude").sort((a, b) => a.t - b.t);
  if (claude.length) {
    const blocks = fiveHourBlocks(claude);
    const last = blocks[blocks.length - 1]!;
    const cur = now < last.end ? last : null;
    const peak = blocks.filter((b) => b !== cur).reduce((m, b) => Math.max(m, b.usd), 0);
    const budget = input.budgets.block;
    let hitAt: number | null = null;
    if (cur && budget && cur.usd < budget && cur.last - cur.start >= MIN_PACE_SPAN) {
      const at = cur.last + (budget - cur.usd) / (cur.usd / (cur.last - cur.start));
      if (at < cur.end) hitAt = Math.round(at);
    }
    limits.push({
      tool: "claude", toolLabel: label("claude"), label: "5-hour (est.)", kind: "estimate",
      value: cur ? cur.usd : 0, cap: budget ?? (peak || null), capKind: budget ? "budget" : peak ? "peak" : null,
      start: cur ? cur.start : null, resetsAt: cur ? cur.end : null, asOf: last.last, hitAt,
    });
    if (input.budgets.weekly) {
      const wk = claude.filter((r) => r.t >= now - 7 * 864e5).reduce((s, r) => s + r.usd, 0);
      limits.push({
        tool: "claude", toolLabel: label("claude"), label: "7-day (est.)", kind: "estimate", value: wk,
        cap: input.budgets.weekly, capKind: "budget", start: null, resetsAt: null, asOf: last.last, hitAt: null,
      });
    }
  }
  return { generated: now, today, week: { usd: week }, limits };
}

// ---------------------------------------------------------------- formatting (CLI side)
export const fmtUSD = (n: number): string => (n === 0 ? "$0" : n < 0.01 ? "<$0.01" : n < 100 ? `$${n.toFixed(2)}` : `$${Math.round(n).toLocaleString("en-US")}`);

export function fmtDur(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60e3));
  if (m >= 1440) return `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`;
  if (m >= 60) return `${Math.floor(m / 60)}h ${m % 60}m`;
  return `${m}m`;
}

/**
 * Whether a row describes a window that is still running:
 * rolling 7-day estimates always are; reported windows with no reset time are assumed to be;
 * otherwise the reset must be in the future.
 */
export function isActive(r: LimitRow, now: number): boolean {
  if (r.kind === "estimate" && r.label.startsWith("7-day")) return true;
  if (r.resetsAt === null) return r.kind === "reported";
  return r.resetsAt > now;
}

/** Fraction of the cap used, for rows with a real cap (not the "busiest window" reference). */
export const usedFraction = (r: LimitRow): number | null => (r.cap && r.capKind !== "peak" ? r.value / r.cap : null);
