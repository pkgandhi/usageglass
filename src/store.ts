import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { ADAPTERS } from "./adapters/index.js";
import type { Pricing } from "./pricing.js";
import type { Adapter, FileContext, HostEnv, LimitSnapshot, RateWindow, Sink, UsageEvent } from "./types.js";
import { isObj, num, str } from "./util.js";

interface Rec extends UsageEvent {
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
}

const CHUNK = 8 * 1024 * 1024;
const NL = 0x0a;

export class Store implements Sink {
  readonly records = new Map<string, Rec>();
  readonly limits: Record<string, LimitSnapshot> = {};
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

  // ---------------------------------------------------------------- Sink
  emit(tool: string, ev: UsageEvent): void {
    const prev = this.records.get(ev.key);
    if (prev && prev.out >= ev.out) return; // same response seen again
    const { usd, priced } = this.opts.pricing.cost(ev.model, ev);
    if (!priced) this.unpriced.add(ev.model);
    this.records.set(ev.key, { ...ev, project: ev.project || "unknown", session: `${tool}:${ev.session}`, tool, usd, priced });
    this.changed = true;
  }

  noteLimits(tool: string, t: number, raw: unknown): void {
    if (!isObj(raw)) return;
    if (t < (this.limits[tool]?.seen ?? 0)) return; // keep the most recent snapshot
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
    this.limits[tool] = { seen: t, plan: str(raw.plan_type) ?? null, windows };
    this.changed = true;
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
          count++;
          try {
            if (a.format === "json") this.readWhole(a, file);
            else this.readTail(a, root, file);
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

  private readTail(a: Adapter, root: string, file: string): void {
    const size = statSync(file).size;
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

  private readWhole(a: Adapter, file: string): void {
    const s = statSync(file);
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
    const tables = { models: new Map<string, number>(), projects: new Map<string, number>(), sessions: new Map<string, number>(), tools: new Map<string, number>() };
    const idx = (m: Map<string, number>, k: string): number => {
      let i = m.get(k);
      if (i === undefined) m.set(k, (i = m.size));
      return i;
    };
    const rows = [...this.records.values()]
      .sort((x, y) => x.t - y.t)
      .map((r) => [
        r.t, idx(tables.models, r.model), idx(tables.projects, r.project), idx(tables.sessions, r.session),
        r.inp, r.cw5, r.cw1, r.cr, r.out, r.think, Math.round(r.usd * 1e6) / 1e6, r.sub ? 1 : 0,
        idx(tables.tools, r.tool), r.priced ? 1 : 0,
      ]);
    // Known harness names even when no adapter is active (demo mode).
    const labels = new Map([...ADAPTERS, ...this.opts.adapters].map((a) => [a.id, a.label]));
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
      unpriced: [...this.unpriced].sort(),
      rateLimits: this.limits,
      sources: this.sources,
      limits: this.opts.budgets ?? { block: null, weekly: null },
      pricesFile: this.opts.pricesFile ?? null,
      demo: !!this.opts.demo,
    });
  }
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
