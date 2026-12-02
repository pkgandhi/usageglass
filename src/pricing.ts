import { readFileSync } from "node:fs";

/** USD per 1M tokens: [input, output, cacheRead, cacheWrite (short), cacheWrite (long)]. */
export type Rate = [number, number, number, number, number];

/** One model's price over a period, with an optional higher rate for long prompts. */
interface Price {
  rate: Rate;
  /** Prompts (all input tokens) above this many tokens use `longRate`. */
  above?: number;
  longRate?: Rate;
  /** Epoch ms this price takes effect (absent: always). */
  from?: number;
}

/**
 * Built-in list prices, USD per 1M tokens, matched by the longest model-id prefix
 * ("claude-opus-5-5" wins over "claude-opus-5"). Checked 2026-12-02 against:
 *  - Anthropic: the Claude API pricing reference (cache writes: 1.25x input for 5 minutes,
 *    2x input for 1 hour).
 *  - OpenAI: developers.openai.com/api/docs/pricing, Standard tier. Long context is more than
 *    272K input tokens. Cache writes: the "30m write" and "12h write" columns.
 *  - Google: aistudio.google.com/docs/pricing, paid tier. Gemini caches implicitly (no write
 *    price); context-cache storage fees per hour are not included. Gemini 2.5 Pro/Flash are no
 *    longer on that page; their rates are the last published ones.
 * Fast/priority modes, batch, regional uplifts and storage fees are not modeled.
 */
const anthropic = (i: number, o: number, cr: number): Price => ({ rate: [i, o, cr, i * 1.25, i * 2] });
const openai = (short: Rate, long: Rate): Price => ({ rate: short, above: 272_000, longRate: long });
const gemini = (i: number, o: number, cr: number, tier?: { above: number; i: number; o: number; cr: number }): Price => ({
  rate: [i, o, cr, i, i],
  ...(tier ? { above: tier.above, longRate: [tier.i, tier.o, tier.cr, tier.i, tier.i] as Rate } : {}),
});
const JAN_2027 = Date.UTC(2027, 0, 1);

const BUILT_IN: Record<string, Price[]> = {
  // Anthropic
  "claude-fable-5-2": [anthropic(8, 40, 0.2)],
  "claude-mythos-5-2": [anthropic(8, 40, 0.2)],
  "claude-fable-5-1": [anthropic(10, 50, 0.25)],
  "claude-mythos-5-1": [anthropic(10, 50, 0.25)],
  "claude-fable-5": [anthropic(10, 50, 1)],
  "claude-mythos-5": [anthropic(10, 50, 1)],
  "claude-opus-5-5": [anthropic(4, 20, 0.2)],
  "claude-opus-5": [anthropic(5, 25, 0.5)],
  "claude-opus-4-8": [anthropic(5, 25, 0.5)],
  "claude-opus-4-7": [anthropic(5, 25, 0.5)],
  "claude-opus-4-6": [anthropic(5, 25, 0.5)],
  "claude-opus-4-5": [anthropic(5, 25, 0.5)],
  "claude-opus-4": [anthropic(15, 75, 1.5)], // Opus 4 and 4.1
  "claude-sonnet-5-5": [anthropic(2, 10, 0.1)],
  "claude-sonnet-5": [anthropic(2, 10, 0.2)],
  "claude-sonnet-4": [anthropic(3, 15, 0.3)], // Sonnet 4, 4.5, 4.6
  "claude-3-7-sonnet": [anthropic(3, 15, 0.3)],
  // Haiku 5.5: 5x every rate when the prompt is over 100K tokens.
  "claude-haiku-5-5": [{ ...anthropic(0.1, 0.5, 0.01), above: 100_000, longRate: [0.5, 2.5, 0.05, 0.625, 1] }],
  "claude-haiku-4-5": [anthropic(1, 5, 0.1)],
  "claude-3-5-haiku": [anthropic(0.8, 4, 0.08)],

  // OpenAI (Codex): [input, output, cached input, 30m write, 12h write]
  "gpt-6.2-astra": [openai([8, 40, 0.4, 10, 20], [16, 60, 0.8, 20, 40])],
  "gpt-6-astra": [openai([10, 50, 1, 12.5, 25], [20, 75, 2, 25, 50])],
  "gpt-6.2-sol": [openai([2, 10, 0.1, 2.5, 5], [4, 15, 0.2, 5, 10])],
  "gpt-6.1-sol": [openai([2, 10, 0.1, 2.5, 5], [4, 15, 0.2, 5, 10])],
  "gpt-6-sol": [openai([2, 10, 0.2, 2.5, 5], [4, 15, 0.4, 5, 10])],
  "gpt-6.1-terra": [openai([1, 5, 0.05, 1.25, 2.5], [2, 7.5, 0.1, 2.5, 5])],
  "gpt-6-luna": [openai([0.1, 0.5, 0.01, 0.125, 0.25], [0.2, 0.75, 0.02, 0.25, 0.5])],

  // Google (Gemini CLI)
  "gemini-4-carbon": [gemini(4, 20, 0.2)],
  "gemini-4-argon": [gemini(4, 20, 0.2)],
  "gemini-4-neon": [gemini(3, 15, 0.15)],
  "gemini-4-hydrogen": [gemini(1.5, 7.5, 0.075)],
  "gemini-3.8-flash": [gemini(0.75, 3.75, 0.075), { ...gemini(1.5, 7.5, 0.15), from: JAN_2027 }],
  "gemini-3.6-flash": [gemini(0.75, 3.75, 0.075), { ...gemini(1.5, 7.5, 0.15), from: JAN_2027 }],
  "gemini-3.5-flash-lite": [gemini(0.3, 2.5, 0.03)],
  "gemini-3.1-pro": [gemini(2, 12, 0.2, { above: 200_000, i: 4, o: 18, cr: 0.4 })],
  "gemini-3.1-flash-lite": [gemini(0.25, 1.5, 0.025)],
  "gemini-3-flash": [gemini(0.5, 3, 0.05)],
  "gemini-2.5-pro": [gemini(1.25, 10, 0.125, { above: 200_000, i: 2.5, o: 15, cr: 0.25 })],
  "gemini-2.5-flash-lite": [gemini(0.1, 0.4, 0.01)],
  "gemini-2.5-flash": [gemini(0.3, 2.5, 0.03)],
};

export interface PriceOverride {
  input: number;
  output: number;
  cache_read?: number;
  cache_write?: number;
}

export class Pricing {
  private table = new Map<string, Price[]>();
  private prefixes: string[] = [];

  constructor(overrides: Record<string, unknown> = {}) {
    for (const [k, v] of Object.entries(BUILT_IN)) this.table.set(k, v);
    for (const [k, v] of Object.entries(overrides)) {
      if (k.startsWith("_")) continue;
      const rate = parseOverride(k, v);
      if (rate) this.table.set(k.toLowerCase(), [{ rate }]); // an override replaces the built-in price
    }
    this.prefixes = [...this.table.keys()].sort((a, b) => b.length - a.length);
  }

  private price(model: string, t: number): Price | null {
    const base = model.split("[")[0]!.toLowerCase();
    const p = this.prefixes.find((x) => base.startsWith(x));
    if (!p) return null;
    const periods = this.table.get(p)!;
    let cur = periods[0]!;
    for (const x of periods) if ((x.from ?? -Infinity) <= t) cur = x;
    return cur;
  }

  /** Short-prompt rates in effect at `t` (default now), or null if the model has no price. */
  rate(model: string, t = Date.now()): Rate | null {
    return this.price(model, t)?.rate ?? null;
  }

  /** Estimated USD for one response, and whether the model had a price. */
  cost(model: string, e: { t?: number; inp: number; cw5: number; cw1: number; cr: number; out: number; fast?: boolean }): { usd: number; priced: boolean } {
    const p = this.price(model, e.t ?? Date.now());
    if (!p) return { usd: 0, priced: false };
    const prompt = e.inp + e.cw5 + e.cw1 + e.cr;
    const [pin, pout, pcr, w5, w1] = p.above !== undefined && p.longRate && prompt > p.above ? p.longRate : p.rate;
    const usd = (e.inp * pin + e.cw5 * w5 + e.cw1 * w1 + e.cr * pcr + e.out * pout) / 1e6;
    return { usd: usd * (e.fast ? 2 : 1), priced: true };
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
