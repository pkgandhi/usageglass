import type { Rec } from "./store.js";
import type { PromptInfo } from "./types.js";

export const GROUPS = ["day", "week", "month", "tool", "model", "project", "branch", "session", "prompt"] as const;
export type Group = (typeof GROUPS)[number];
export const FORMATS = ["table", "csv", "json"] as const;
export type Format = (typeof FORMATS)[number];

export interface ReportRow {
  key: string;
  requests: number;
  prompts: number;
  input: number;
  cache_write: number;
  cache_read: number;
  output: number;
  reasoning: number;
  cost_usd: number;
  /** Requests on models with no known price (counted as $0). */
  unpriced: number;
}

export interface ReportOptions {
  by: Group;
  from: number;
  to: number;
  tool?: string;
  labels?: Map<string, string>;
  prompts?: Map<string, PromptInfo>;
}

const pad = (n: number) => String(n).padStart(2, "0");
const localDate = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** Monday of the record's local week, as YYYY-MM-DD. */
function weekOf(t: number): string {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return localDate(d);
}

function keyOf(r: Rec, o: ReportOptions): string {
  switch (o.by) {
    case "day": return localDate(new Date(r.t));
    case "week": return weekOf(r.t);
    case "month": return localDate(new Date(r.t)).slice(0, 7);
    case "tool": return o.labels?.get(r.tool) ?? r.tool;
    case "model": return r.model;
    case "project": return r.project;
    case "branch": return r.branch ?? "(none)";
    case "session": return r.session.slice(r.session.indexOf(":") + 1);
    case "prompt": {
      const p = r.prompt ? o.prompts?.get(r.prompt) : undefined;
      if (!p) return "(no prompt)";
      return `${localDate(new Date(p.t))} ${new Date(p.t).toTimeString().slice(0, 5)} ${p.text ?? "(no text)"}`;
    }
  }
}

/** Groups usage in [from, to) by the chosen key. Time groups are sorted by time, others by cost. */
export function buildReport(records: Iterable<Rec>, o: ReportOptions): ReportRow[] {
  const rows = new Map<string, ReportRow & { _prompts: Set<string> }>();
  for (const r of records) {
    if (r.t < o.from || r.t >= o.to || (o.tool && r.tool !== o.tool)) continue;
    const key = keyOf(r, o);
    let row = rows.get(key);
    if (!row) {
      row = { key, requests: 0, prompts: 0, input: 0, cache_write: 0, cache_read: 0, output: 0, reasoning: 0, cost_usd: 0, unpriced: 0, _prompts: new Set() };
      rows.set(key, row);
    }
    row.requests++;
    if (r.prompt) row._prompts.add(r.prompt);
    row.input += r.inp;
    row.cache_write += r.cw5 + r.cw1;
    row.cache_read += r.cr;
    row.output += r.out;
    row.reasoning += r.think;
    row.cost_usd += r.usd;
    if (!r.priced) row.unpriced++;
  }
  const out = [...rows.values()].map(({ _prompts, ...row }) => ({ ...row, prompts: _prompts.size, cost_usd: Math.round(row.cost_usd * 1e6) / 1e6 }));
  const byTime = o.by === "day" || o.by === "week" || o.by === "month";
  return out.sort(byTime ? (a, b) => (a.key < b.key ? -1 : 1) : (a, b) => b.cost_usd - a.cost_usd || b.requests - a.requests);
}

const COLUMNS: (keyof ReportRow)[] = ["key", "requests", "prompts", "input", "cache_write", "cache_read", "output", "reasoning", "cost_usd", "unpriced"];

function totals(rows: ReportRow[]): ReportRow {
  const t: ReportRow = { key: "Total", requests: 0, prompts: 0, input: 0, cache_write: 0, cache_read: 0, output: 0, reasoning: 0, cost_usd: 0, unpriced: 0 };
  for (const r of rows) for (const c of COLUMNS) if (c !== "key") (t[c] as number) += r[c] as number;
  t.cost_usd = Math.round(t.cost_usd * 1e6) / 1e6;
  return t;
}

/** RFC 4180 field: quoted when it contains a comma, quote or newline; leading =+-@ neutralized for spreadsheets. */
function csvField(v: unknown): string {
  let s = String(v);
  if (typeof v === "string" && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const human = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(n));

export function formatReport(rows: ReportRow[], format: Format, by: Group): string {
  if (format === "json") return JSON.stringify({ by, rows, total: totals(rows) }, null, 2) + "\n";
  if (format === "csv") {
    const header = [by, ...COLUMNS.slice(1)];
    return [header, ...rows.map((r) => COLUMNS.map((c) => r[c]))].map((line) => line.map(csvField).join(",")).join("\n") + "\n";
  }
  if (!rows.length) return "No usage in this period.\n";
  const head = [by, "requests", "prompts", "input", "cache write", "cache read", "output", "cost"];
  const cell = (r: ReportRow) => [
    r.key.length > 60 ? r.key.slice(0, 59) + "…" : r.key, String(r.requests), String(r.prompts), human(r.input),
    human(r.cache_write), human(r.cache_read), human(r.output), `$${r.cost_usd.toFixed(2)}${r.unpriced ? "*" : ""}`,
  ];
  const body = [...rows.map(cell), cell(totals(rows))];
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((b) => b[i]!.length)));
  const line = (cols: string[]) => cols.map((c, i) => (i === 0 ? c.padEnd(widths[i]!) : c.padStart(widths[i]!))).join("  ").trimEnd();
  const out = [line(head), widths.map((w) => "-".repeat(w)).join("  "), ...body.slice(0, -1).map(line), widths.map((w) => "-".repeat(w)).join("  "), line(body[body.length - 1]!)];
  if (rows.some((r) => r.unpriced)) out.push("", "* includes requests on models with no known price, counted as $0 (add them with --prices)");
  return out.join("\n") + "\n";
}

/**
 * "30d", "12h", "2w" (before `now`), or a local date "2026-11-01" / ISO time. Returns epoch ms or
 * null if it can't be read.
 */
export function parseWhen(s: string, now: number): number | null {
  const rel = /^(\d+(?:\.\d+)?)([hdw])$/.exec(s.trim());
  if (rel) return now - Number(rel[1]) * { h: 36e5, d: 864e5, w: 7 * 864e5 }[rel[2] as "h" | "d" | "w"];
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.trim());
  if (day) {
    const d = new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3]));
    return d.getMonth() === Number(day[2]) - 1 ? d.getTime() : null;
  }
  const t = Date.parse(s);
  return Number.isFinite(t) && /^\d{4}-/.test(s) ? t : null;
}
