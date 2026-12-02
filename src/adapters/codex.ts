import { join } from "node:path";
import type { Adapter, FileContext, Sink } from "../types.js";
import { baseName, existingDirs, num, obj, parseTime, str } from "../util.js";

/**
 * Codex CLI: ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl (and archived_sessions).
 * Newer versions write a `token_usage_record` per model response (keyed by response_id).
 * Older versions only write `event_msg` / `token_count` with `last_token_usage`; there we key
 * by the running total so repeated events for the same response are counted once.
 * `token_count` events also carry the plan's rate limits, which we surface as-is.
 *
 * OpenAI convention: input_tokens includes cached tokens; output_tokens includes reasoning.
 */
export const codex: Adapter = {
  id: "codex",
  label: "Codex",
  format: "jsonl",
  lineHints: ['"session_meta"', '"turn_context"', '"token_usage_record"', '"token_count"'],

  roots({ home, env }) {
    const base = env.CODEX_HOME || join(home, ".codex");
    return existingDirs(home, [join(base, "sessions"), join(base, "archived_sessions")]);
  },

  matches: (file) => file.endsWith(".jsonl"),

  line(d, ctx, sink) {
    const type = d.type;
    const p = obj(d.payload);
    if (type === "session_meta") {
      ctx.session = str(p.id) ?? str(p.session_id) ?? ctx.session;
      ctx.project = baseName(p.cwd) ?? ctx.project;
    } else if (type === "turn_context") {
      ctx.model = str(p.model) ?? ctx.model;
      ctx.project = baseName(p.cwd) ?? ctx.project;
    } else if (type === "token_usage_record") {
      ctx.hasRecords = true;
      const key = str(p.response_id) ?? `${str(p.turn_id) ?? ""}:${String(d.timestamp)}`;
      emitUsage(key, d.timestamp, obj(p.usage), ctx, sink);
    } else if (type === "event_msg" && p.type === "token_count") {
      const t = parseTime(d.timestamp);
      if (p.rate_limits && t !== null) sink.noteLimits("codex", t, p.rate_limits);
      const info = obj(p.info);
      if (ctx.hasRecords || !info.last_token_usage) return;
      const total = obj(info.total_token_usage).total_tokens;
      emitUsage(`${String(ctx.session ?? ctx.path)}:${String(total)}`, d.timestamp, obj(info.last_token_usage), ctx, sink);
    }
  },
};

function emitUsage(key: string, ts: unknown, u: Record<string, unknown>, ctx: FileContext, sink: Sink): void {
  const t = parseTime(ts);
  if (t === null) return;
  const totalIn = num(u.input_tokens);
  const cached = num(u.cached_input_tokens);
  const cacheWrite = num(u.cache_write_input_tokens);
  sink.emit("codex", {
    key: `codex:${key}`,
    t,
    model: (ctx.model as string | undefined) ?? "codex-unknown",
    project: (ctx.project as string | undefined) ?? "codex",
    session: (ctx.session as string | undefined) ?? ctx.path,
    inp: Math.max(totalIn - cached - cacheWrite, 0),
    cw5: cacheWrite,
    cw1: 0,
    cr: cached,
    out: num(u.output_tokens),
    think: num(u.reasoning_output_tokens),
  });
}
