/**
 * Subscription plans that include each coding agent, with their monthly USD list price.
 * Checked 2026-12-02. `confirmed` means the price was read on the vendor's own pricing page;
 * otherwise it comes from third-party price lists and the dashboard says so. Users can always
 * pick "Custom" and enter what they actually pay.
 */
export interface Plan {
  id: string;
  tool: string;
  name: string;
  /** Monthly price when billed monthly. */
  usd: number;
  /** Per-month price when billed annually, if offered. */
  annual?: number;
  confirmed: boolean;
  source: string;
}

export const PLANS: Plan[] = [
  { id: "claude-pro", tool: "claude", name: "Claude Pro", usd: 20, annual: 17, confirmed: true, source: "claude.com/pricing" },
  { id: "claude-max", tool: "claude", name: "Claude Max", usd: 100, confirmed: true, source: "claude.com/pricing" },
  { id: "claude-ultra", tool: "claude", name: "Claude Ultra", usd: 200, confirmed: true, source: "claude.com/pricing" },
  { id: "claude-team-standard", tool: "claude", name: "Claude Team (Standard seat)", usd: 25, annual: 20, confirmed: true, source: "claude.com/pricing" },
  { id: "claude-team-premium", tool: "claude", name: "Claude Team (Premium seat)", usd: 125, annual: 100, confirmed: true, source: "claude.com/pricing" },
  { id: "chatgpt-plus", tool: "codex", name: "ChatGPT Plus", usd: 20, confirmed: false, source: "third-party price lists (chatgpt.com/pricing shows no prices without JavaScript)" },
  { id: "chatgpt-pro-100", tool: "codex", name: "ChatGPT Pro ($100 tier)", usd: 100, confirmed: false, source: "third-party price lists" },
  { id: "chatgpt-pro-200", tool: "codex", name: "ChatGPT Pro ($200 tier)", usd: 200, confirmed: false, source: "third-party price lists" },
  { id: "chatgpt-pro-500", tool: "codex", name: "ChatGPT Pro ($500 tier)", usd: 500, confirmed: false, source: "third-party price lists" },
  { id: "google-ai-pro", tool: "gemini", name: "Google AI Pro", usd: 19.99, annual: 199.99 / 12, confirmed: true, source: "one.google.com/about/google-ai-plans" },
  { id: "google-ai-ultra", tool: "gemini", name: "Google AI Ultra", usd: 99.99, confirmed: true, source: "one.google.com/about/google-ai-plans" },
];

/** What the user pays for a harness: a catalog plan or a custom monthly amount. */
export interface PlanChoice {
  /** Catalog id, or "custom". */
  id: string;
  usd: number;
}

/** Codex logs the account's plan type; map the unambiguous ones to a catalog plan. */
export const CODEX_PLAN_TYPES: Record<string, string> = { plus: "chatgpt-plus" };

/**
 * Parses --plan values: "claude=max", "claude=claude-max", "codex=20", "gemini=google-ai-pro".
 * Throws with a readable message on anything else.
 */
export function parsePlanArg(v: string, tools: string[]): Record<string, PlanChoice> {
  const out: Record<string, PlanChoice> = {};
  for (const part of v.split(",")) {
    const m = /^\s*([a-z]+)\s*=\s*(.+?)\s*$/i.exec(part);
    const tool = m?.[1]!.toLowerCase();
    if (!m || !tool || !tools.includes(tool)) throw new Error(`--plan expects tool=plan pairs with tools ${tools.join(", ")}, e.g. claude=max,codex=chatgpt-plus or claude=100; got "${part}"`);
    const val = m[2]!.toLowerCase().replace(/^\$/, "");
    const n = Number(val);
    if (/^\d+(\.\d+)?$/.test(val) && Number.isFinite(n)) {
      out[tool] = { id: "custom", usd: n };
      continue;
    }
    const plan = PLANS.find((p) => p.tool === tool && (p.id === val || p.id === `${tool === "codex" ? "chatgpt" : tool === "gemini" ? "google-ai" : tool}-${val}`));
    if (!plan) throw new Error(`--plan: unknown ${tool} plan "${m[2]}". Known: ${PLANS.filter((p) => p.tool === tool).map((p) => p.id).join(", ")}, or a monthly amount like ${tool}=100`);
    out[tool] = { id: plan.id, usd: plan.usd };
  }
  return out;
}
