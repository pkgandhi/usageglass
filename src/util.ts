import { existsSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";

/** Finite non-negative number, else 0. */
export const num = (x: unknown): number => (typeof x === "number" && Number.isFinite(x) && x > 0 ? x : 0);

export const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);

export const obj = (x: unknown): Record<string, unknown> => (isObj(x) ? x : {});

export const str = (x: unknown): string | undefined => (typeof x === "string" && x ? x : undefined);

/** ISO-8601 timestamp to epoch ms, or null. */
export function parseTime(x: unknown): number | null {
  if (typeof x !== "string") return null;
  const t = Date.parse(x);
  return Number.isFinite(t) ? t : null;
}

/** Last path segment, for POSIX or Windows paths. */
export function baseName(p: unknown): string | undefined {
  if (typeof p !== "string") return undefined;
  const parts = p.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || undefined;
}

const MAX_PROMPT = 280;

/**
 * Human-typed prompt text from a message's content (string, or blocks with `text`), collapsed and
 * truncated. Returns null for empty content and for harness-injected text that starts with "<"
 * (slash commands, system reminders, environment context).
 */
export function promptText(content: unknown): string | null {
  let s = "";
  if (typeof content === "string") s = content;
  else if (Array.isArray(content)) {
    for (const b of content) {
      const text = isObj(b) && (b.type === "text" || b.type === "input_text" || b.type === undefined) ? b.text : undefined;
      if (typeof text === "string" && text.trim() && !text.trimStart().startsWith("<")) {
        s = text;
        break;
      }
    }
  }
  s = s.replace(/\s+/g, " ").trim();
  if (!s || s.startsWith("<")) return null;
  return s.length > MAX_PROMPT ? s.slice(0, MAX_PROMPT - 1) + "…" : s;
}

/** Expand ~, resolve, keep only existing directories, de-duplicate. */
export function existingDirs(home: string, paths: string[]): string[] {
  const out: string[] = [];
  for (let p of paths) {
    if (!p) continue;
    if (p === "~" || p.startsWith("~/") || p.startsWith("~\\")) p = join(home, p.slice(1));
    try {
      if (!existsSync(p) || !statSync(p).isDirectory()) continue;
      const real = realpathSync(p);
      if (!out.includes(real)) out.push(real);
    } catch {
      /* unreadable: skip */
    }
  }
  return out;
}
