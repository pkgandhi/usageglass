import { fmtDur, fmtUSD, isActive, type Summary } from "./summary.js";

/** "$20" for whole-dollar budgets, else the usual format. */
const fmtCap = (n: number): string => (Number.isInteger(n) ? `$${n.toLocaleString("en-US")}` : fmtUSD(n));

export interface StatuslineInput {
  summary: Summary;
  now: number;
  /** Cost of the session the status line belongs to, if known. */
  sessionUsd?: number | null;
}

/**
 * One short line for a terminal status bar, e.g.
 * "session $1.20 · 5h $4.10/$20 (21%) resets 2h 10m · Codex 5h 42% full in ~1h 52m · today $8.40"
 */
export function statusline({ summary, now, sessionUsd }: StatuslineInput): string {
  const parts: string[] = [];
  if (sessionUsd != null) parts.push(`session ${fmtUSD(sessionUsd)}`);
  for (const r of summary.limits) {
    if (!isActive(r, now)) continue;
    const short = r.label.replace(" (est.)", "").replace("5-hour", "5h").replace("Weekly", "wk").replace("7-day", "7d");
    const who = r.tool === "claude" ? "" : `${r.toolLabel} `;
    let s: string;
    if (r.kind === "reported") s = `${who}${short} ${Math.round(r.value)}%`;
    else if (r.capKind === "budget" && r.cap) s = `${who}${short} ${fmtUSD(r.value)}/${fmtCap(r.cap)} (${Math.round((r.value / r.cap) * 100)}%)`;
    else s = `${who}${short} ${fmtUSD(r.value)}`;
    if (r.hitAt && r.hitAt > now) s += ` full in ~${fmtDur(r.hitAt - now)}`;
    else if (r.resetsAt && r.kind === "estimate") s += ` resets ${fmtDur(r.resetsAt - now)}`;
    parts.push(s);
  }
  parts.push(`today ${fmtUSD(summary.today.usd)}`);
  return parts.join(" · ");
}
