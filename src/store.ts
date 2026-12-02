import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync, type Stats } from "node:fs";
import { join, relative, sep } from "node:path";
import { ADAPTERS } from "./adapters/index.js";
import { CODEX_PLAN_TYPES, PLANS, type PlanChoice } from "./plans.js";
import type { Pricing } from "./pricing.js";
import { summarize, type Summary } from "./summary.js";
import type { Adapter, CompactionInfo, FileContext, HostEnv, LimitSnapshot, PromptInfo, RateWindow, Sink, UsageEvent } from "./types.js";
import { isObj, num, str } from "./util.js";

export interface Rec extends UsageEvent {
  tool: string;
  usd: number;
  priced: boolean;
}

interface TailState {
  kind: "tail";
  offset: number;
  rest: Buffer;
  ctx: FileContext;
}
interface WholeState {
  kind: "whole";
  sig: string;
}

export interface SourceInfo {
  label: string;
  roots: string[];
  files: number;
}

export interface StoreOptions {
  adapters: Adapter[];
  pricing: Pricing;
  host: HostEnv;
  budgets?: { block: number | null; weekly: number | null };
  pricesFile?: string | null;
  appVersion?: string;
  demo?: boolean;
  /** Skip files last modified before this epoch ms (fast partial scans, e.g. for the statusline). */
  since?: number;
  /** Leave prompt text out of the payload (costs per prompt are still shown). */
  hidePrompts?: boolean;
  /** What the user pays per harness (from --plan), for plan value and plan-based cost. */
  plans?: Record<string, PlanChoice>;
}

/**
 * Why a response wrote to the prompt cache (payload field; 0 when it wrote nothing):
 * 1 first request of a thread; 3 normal growth (it read most of the previous context back);
 * otherwise the earlier context was written again: 2 after a pause longer than the cache
 * lifetime (expired), 4 within it (the prefix changed, e.g. edited instructions or tools).
 */
export const CACHE = { NONE: 0, START: 1, BREAK: 2, NEW: 3, MISS: 4 } as const;

const CHUNK = 8 * 1024 * 1024;
const NL = 0x0a;
const HISTORY_SPAN = 8 * 864e5;

export class Store implements Sink {
  readonly records = new Map<string, Rec>();
  readonly prompts = new Map<string, PromptInfo & { tool: string }>();
  readonly compactions = new Map<string, CompactionInfo & { tool: string }>();
  readonly limits: Record<string, LimitSnapshot> = {};
  readonly limitHistory: Record<string, LimitSnapshot[]> = {};
  readonly unpriced = new Set<string>();
  readonly sources: Record<string, SourceInfo> = {};
  version = 0;
  private payload = "{}";
  private files = new Map<string, TailState | WholeState>();
  private changed = false;

  constructor(private opts: StoreOptions) {}

  /** JSON served at /api/data. */
  get json(): string {
    return this.payload;
  }

  get budgets(): { block: number | null; weekly: number | null } {
    return this.opts.budgets ?? { block: null, weekly: null };
  }

  // ---------------------------------------------------------------- Sink
  emit(tool: string, ev: UsageEvent): void {
    const prev = this.records.get(ev.key);
    if (prev && prev.out >= ev.out) return; // same response seen again
    const { usd, priced } = this.opts.pricing.cost(ev.model, ev);
    if (!priced) this.unpriced.add(ev.model);
    this.records.set(ev.key, { ...ev, project: ev.project || "unknown", session: `${tool}:${ev.session}`, tool, usd, priced });
    this.changed = true;
  }

  prompt(tool: string, p: PromptInfo): void {
    const prev = this.prompts.get(p.id);
    if (!prev) {
      this.prompts.set(p.id, { ...p, session: `${tool}:${p.session}`, tool });
      this.changed = true;
      return;
    }
    if (p.t < prev.t) {
      prev.t = p.t;
      this.changed = true;
    }
    if (!prev.text && p.text) {
      prev.text = p.text;
      this.changed = true;
    }
  }

  compaction(tool: string, c: CompactionInfo): void {
    const session = `${tool}:${c.session}`;
    const key = `${session}@${c.t}`;
    if (this.compactions.has(key)) return;
    this.compactions.set(key, { ...c, session, tool });
    this.changed = true;
  }

  noteLimits(tool: string, t: number, raw: unknown): void {
    if (!isObj(raw)) return;
    const windows: RateWindow[] = [];
    for (const k of ["primary", "secondary"]) {
      const w = raw[k];
      if (!isObj(w) || typeof w.used_percent !== "number") continue;
      const minutes = num(w.window_minutes);
      const resets = num(w.resets_at);
      windows.push({
        label: minutes === 300 ? "5-hour" : minutes === 10080 ? "Weekly" : minutes >= 60 ? `${+(minutes / 60).toFixed(1)}h` : minutes ? `${minutes}m` : k,
        used: w.used_percent,
        minutes,
        resets: resets ? resets * 1000 : null,
      });
    }
    if (!windows.length) return;
    const snap: LimitSnapshot = { seen: t, plan: str(raw.plan_type) ?? null, windows };
    // Recent readings, for the pace forecast.
    const hist = (this.limitHistory[tool] ??= []);
    if (!hist.some((h) => h.seen === t)) {
      hist.push(snap);
      const newest = Math.max(...hist.map((h) => h.seen));
      this.limitHistory[tool] = hist.filter((h) => h.seen >= newest - HISTORY_SPAN).sort((a, b) => a.seen - b.seen).slice(-2000);
      this.changed = true;
    }
    if (t < (this.limits[tool]?.seen ?? 0)) return; // keep the most recent snapshot
    this.limits[tool] = snap;
    this.changed = true;
  }

  /** --plan choices, plus plans the logs reveal (Codex logs its plan type) when not given. */
  private planChoices(): Record<string, PlanChoice & { detected?: boolean }> {
    const out: Record<string, PlanChoice & { detected?: boolean }> = { ...(this.opts.plans ?? {}) };
    const type = this.limits.codex?.plan;
    const id = type ? CODEX_PLAN_TYPES[type] : undefined;
    const plan = id ? PLANS.find((p) => p.id === id) : undefined;
    if (!out.codex && plan) out.codex = { id: plan.id, usd: plan.usd, detected: true };
    return out;
  }

  // ---------------------------------------------------------------- scanning
  /** Reads whatever is new in every log file. Returns true if the data changed. */
  scan(): boolean {
    for (const a of this.opts.adapters) {
      const roots = a.roots(this.opts.host);
      let count = 0;
      for (const root of roots) {
        for (const file of walk(root)) {
          if (!a.matches(file)) continue;
          let st: Stats;
          try {
            st = statSync(file);
          } catch {
            continue;
          }
          if (this.opts.since && st.mtimeMs < this.opts.since) continue;
          count++;
          try {
            if (a.format === "json") this.readWhole(a, file, st);
            else this.readTail(a, root, file, st.size);
          } catch {
            /* unreadable or vanished file: try again next scan */
          }
        }
      }
      this.sources[a.id] = { label: a.label, roots, files: count };
    }
    return this.commit();
  }

  /** Rebuilds the payload if anything changed since the last commit. */
  commit(): boolean {
    if (!this.changed && this.version > 0) return false;
    this.changed = false;
    this.version++;
    this.payload = this.build();
    return true;
  }

  summary(now = Date.now()): Summary {
    return summarize({
      records: [...this.records.values()],
      limits: this.limits,
      history: this.limitHistory,
      budgets: this.budgets,
      labels: labelMap(this.opts.adapters),
      now,
    });
  }

  private readTail(a: Adapter, root: string, file: string, size: number): void {
    let st = this.files.get(file) as TailState | undefined;
    if (!st || size < st.offset) {
      // new file, or rewritten/truncated: start over
      st = { kind: "tail", offset: 0, rest: Buffer.alloc(0), ctx: { path: file, topDir: relative(root, file).split(sep)[0] ?? "" } };
      this.files.set(file, st);
    }
    if (size === st.offset) return;
    const fd = openSync(file, "r");
    try {
      while (st.offset < size) {
        const want = Math.min(CHUNK, size - st.offset);
        const buf = Buffer.allocUnsafe(want);
        const got = readSync(fd, buf, 0, want, st.offset);
        if (got <= 0) break;
        st.offset += got;
        this.feedLines(a, st, buf.subarray(0, got));
      }
    } finally {
      closeSync(fd);
    }
  }

  private feedLines(a: Adapter, st: TailState, chunk: Buffer): void {
    const data = st.rest.length ? Buffer.concat([st.rest, chunk]) : chunk;
    let start = 0;
    for (let nl = data.indexOf(NL, start); nl !== -1; nl = data.indexOf(NL, start)) {
      this.handleLine(a, st.ctx, data.subarray(start, nl));
      start = nl + 1;
    }
    st.rest = Buffer.from(data.subarray(start)); // partial last line, completed by a later write
  }

  private handleLine(a: Adapter, ctx: FileContext, line: Buffer): void {
    if (line.length < 2 || !a.line) return;
    if (a.lineHints && !a.lineHints.some((h) => line.includes(h))) return;
    let d: unknown;
    try {
      d = JSON.parse(line.toString("utf8"));
    } catch {
      return;
    }
    if (isObj(d)) a.line(d, ctx, this);
  }

  private readWhole(a: Adapter, file: string, s: Stats): void {
    const sig = `${s.mtimeMs}:${s.size}`;
    const prev = this.files.get(file) as WholeState | undefined;
    if (prev?.sig === sig) return;
    let data: unknown;
    try {
      data = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return; // probably mid-write; retry next scan
    }
    this.files.set(file, { kind: "whole", sig });
    a.document?.(data, file, this);
  }

  // ---------------------------------------------------------------- payload
  private build(): string {
    const tables = {
      models: new Map<string, number>(), projects: new Map<string, number>(), sessions: new Map<string, number>(),
      tools: new Map<string, number>(), prompts: new Map<string, number>(), branches: new Map<string, number>(),
    };
    const idx = (m: Map<string, number>, k: string): number => {
      let i = m.get(k);
      if (i === undefined) m.set(k, (i = m.size));
      return i;
    };
    const sorted = [...this.records.values()].sort((x, y) => x.t - y.t);
    const cache = classifyCache(sorted);
    // Only prompts that led to usage, in time order.
    const used = new Set<string>();
    for (const r of sorted) if (r.prompt && this.prompts.has(r.prompt)) used.add(r.prompt);
    const promptRows = [...used].map((id) => this.prompts.get(id)!).sort((a, b) => a.t - b.t)
      .map((p) => {
        idx(tables.prompts, p.id);
        return [p.t, this.opts.hidePrompts ? null : p.text, idx(tables.tools, p.tool), idx(tables.projects, p.project || "unknown"), idx(tables.sessions, p.session)];
      });
    const rows = sorted.map((r) => [
      r.t, idx(tables.models, r.model), idx(tables.projects, r.project), idx(tables.sessions, r.session),
      r.inp, r.cw5, r.cw1, r.cr, r.out, r.think, Math.round(r.usd * 1e6) / 1e6, r.sub ? 1 : 0,
      idx(tables.tools, r.tool), r.priced ? 1 : 0,
      r.prompt !== undefined ? tables.prompts.get(r.prompt) ?? -1 : -1,
      cache.get(r) ?? CACHE.NONE,
      r.window ?? 0,
      r.branch ? idx(tables.branches, r.branch) : -1,
    ]);
    // Compactions in sessions that have usage: [time, session index, context before or 0].
    const compactions = [...this.compactions.values()]
      .filter((c) => tables.sessions.has(c.session))
      .sort((a, b) => a.t - b.t)
      .map((c) => [c.t, tables.sessions.get(c.session)!, c.pre ?? 0]);
    const labels = labelMap(this.opts.adapters);
    const prices: Record<string, unknown> = {};
    for (const m of tables.models.keys()) prices[m] = this.opts.pricing.rate(m);
    return JSON.stringify({
      app: { name: "usageglass", version: this.opts.appVersion ?? "dev" },
      version: this.version,
      models: [...tables.models.keys()],
      prices,
      projects: [...tables.projects.keys()],
      tools: [...tables.tools.keys()].map((id) => ({ id, label: labels.get(id) ?? id })),
      records: rows,
      prompts: promptRows,
      branches: [...tables.branches.keys()],
      compactions,
      plans: this.planChoices(),
      planCatalog: PLANS,
      unpriced: [...this.unpriced].sort(),
      rateLimits: this.limits,
      sources: this.sources,
      limits: this.budgets,
      pricesFile: this.opts.pricesFile ?? null,
      demo: !!this.opts.demo,
      hidePrompts: !!this.opts.hidePrompts,
    });
  }
}

/** Known harness names even when no adapter is active (demo mode). */
function labelMap(active: Adapter[]): Map<string, string> {
  return new Map([...ADAPTERS, ...active].map((a) => [a.id, a.label]));
}

/**
 * Classifies each response's cache writes by comparing it with the previous response in the same
 * thread (session + subagent + model, so side calls on small models don't skew it).
 */
export function classifyCache(sorted: Rec[]): Map<Rec, number> {
  const out = new Map<Rec, number>();
  const prevOf = new Map<string, Rec>();
  for (const r of sorted) {
    const key = `${r.session}|${r.thread ?? ""}|${r.model}`;
    const prev = prevOf.get(key);
    prevOf.set(key, r);
    if (r.cw5 + r.cw1 <= 0) continue;
    let kind: number;
    if (!prev) kind = CACHE.START;
    else if (r.cr >= 0.5 * (prev.inp + prev.cw5 + prev.cw1 + prev.cr)) kind = CACHE.NEW;
    else if (r.t - prev.t > (r.cw1 > 0 ? 36e5 : 5 * 60e3)) kind = CACHE.BREAK;
    else kind = CACHE.MISS;
    out.set(r, kind);
  }
  return out;
}

/** Recursively lists files below dir. Does not follow symlinked directories (avoids cycles). */
function* walk(dir: string): Generator<string> {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.isFile() || e.isSymbolicLink()) yield p;
  }
}
