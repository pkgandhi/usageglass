import { readFileSync } from "node:fs";

/** USD per 1M tokens: [input, output, cacheRead, cacheWrite5m, cacheWrite1h]. */
export type Rate = [number, number, number, number, number];

/**
 * Built-in Anthropic list prices, USD per 1M tokens: [input, output, cacheRead].
 * Anthropic cache writes cost 1.25x input (5-minute TTL) or 2x input (1-hour TTL).
 * Matched by longest model-id prefix, so "claude-opus-5-5" wins over "claude-opus-5".
 */
const ANTHROPIC: Record<string, [number, number, number]> = {
  "claude-fable-5-2": [8, 40, 0.2],
  "claude-mythos-5-2": [8, 40, 0.2],
  "claude-fable-5-1": [10, 50, 0.25],
  "claude-mythos-5-1": [10, 50, 0.25],
  "claude-fable-5": [10, 50, 1],
  "claude-mythos-5": [10, 50, 1],
  "claude-opus-5-5": [4, 20, 0.2],
  "claude-opus-5": [5, 25, 0.5],
  "claude-opus-4-8": [5, 25, 0.5],
  "claude-opus-4-7": [5, 25, 0.5],
  "claude-opus-4-6": [5, 25, 0.5],
  "claude-opus-4-5": [5, 25, 0.5],
  "claude-opus-4": [15, 75, 1.5], // Opus 4 and 4.1
  "claude-sonnet-5-5": [2, 10, 0.1],
  "claude-sonnet-5": [2, 10, 0.2],
  "claude-sonnet-4": [3, 15, 0.3], // Sonnet 4, 4.5, 4.6
  "claude-3-7-sonnet": [3, 15, 0.3],
  "claude-haiku-5-5": [0.1, 0.5, 0.01], // 5x above a 100K-token prompt
  "claude-haiku-4-5": [1, 5, 0.1],
  "claude-3-5-haiku": [0.8, 4, 0.08],
};

export interface PriceOverride {
  input: number;
  output: number;
  cache_read?: number;
  cache_write?: number;
}

export class Pricing {
  private table = new Map<string, Rate>();
  private prefixes: string[] = [];

  constructor(overrides: Record<string, unknown> = {}) {
    for (const [k, [i, o, c]] of Object.entries(ANTHROPIC)) this.table.set(k, [i, o, c, i * 1.25, i * 2]);
    for (const [k, v] of Object.entries(overrides)) {
      if (k.startsWith("_")) continue;
      const rate = parseOverride(k, v);
      if (rate) this.table.set(k.toLowerCase(), rate);
    }
    this.prefixes = [...this.table.keys()].sort((a, b) => b.length - a.length);
  }

  rate(model: string): Rate | null {
    const base = model.split("[")[0]!.toLowerCase();
    for (const p of this.prefixes) if (base.startsWith(p)) return this.table.get(p)!;
    return null;
  }

  /** Estimated USD for one response, and whether the model had a price. */
  cost(model: string, e: { inp: number; cw5: number; cw1: number; cr: number; out: number; fast?: boolean }): { usd: number; priced: boolean } {
    const r = this.rate(model);
    if (!r) return { usd: 0, priced: false };
    const [pin, pout, pcr, w5, w1] = r;
    let mult = e.fast ? 2 : 1;
    if (model.toLowerCase().startsWith("claude-haiku-5-5") && e.inp + e.cw5 + e.cw1 + e.cr > 100_000) mult *= 5;
    const usd = (e.inp * pin + e.cw5 * w5 + e.cw1 * w1 + e.cr * pcr + e.out * pout) / 1e6;
    return { usd: usd * mult, priced: true };
  }
}

function parseOverride(key: string, v: unknown): Rate | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const num = (x: unknown, name: string): number => {
    if (typeof x !== "number" || !Number.isFinite(x) || x < 0) throw new Error(`prices: "${key}".${name} must be a non-negative number`);
    return x;
  };
  if (o.input === undefined || o.input === null) return null;
  const i = num(o.input, "input");
  const out = num(o.output, "output");
  const cr = o.cache_read === undefined ? i : num(o.cache_read, "cache_read");
  const cw = o.cache_write === undefined ? i : num(o.cache_write, "cache_write");
  return [i, out, cr, cw, cw];
}

/** Reads a prices JSON file; returns {} if it does not exist. */
export function loadPriceFile(file: string): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw e;
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new Error(`prices: ${file} is not valid JSON (${(e as Error).message})`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error(`prices: ${file} must contain a JSON object`);
  return data as Record<string, unknown>;
}
