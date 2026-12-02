import { join } from "node:path";
import { contextWindow } from "../context.js";
import type { Adapter, FileContext, Sink } from "../types.js";
import { baseName, existingDirs, num, obj, parseTime, promptText, str } from "../util.js";

/**
 * Codex CLI: ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl (and archived_sessions).
 * Newer versions write a `token_usage_record` per model response (keyed by response_id).
 * Older versions only write `event_msg` / `token_count` with `last_token_usage`; there we key
 * by the running total so repeated events for the same response are counted once.
 * `token_count` events also carry the plan's rate limits, which we surface as-is.
 *
 * Prompts: each user turn has a turn id; usage records carry it, and the user's message is a
 * `response_item` with role "user" tagged with the same turn id.
 *
 * OpenAI convention: input_tokens includes cached tokens; output_tokens includes reasoning.
 */
export const codex: Adapter = {
  id: "codex",
  label: "Codex",
  format: "jsonl",
  lineHints: ['"compacted"', '"session_meta"', '"turn_context"', '"token_usage_record"', '"token_count"', '"task_started"', '"user_message"', '"role":"user"', '"role": "user"'],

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
      ctx.window = num(p.context_window) || ctx.window;
      ctx.branch = str(obj(p.git).branch) ?? ctx.branch;
    } else if (type === "turn_context") {
      ctx.model = str(p.model) ?? ctx.model;
      ctx.project = baseName(p.cwd) ?? ctx.project;
      ctx.turn = str(p.root_turn_id) ?? str(p.turn_id) ?? ctx.turn;
    } else if (type === "response_item" && p.type === "message" && p.role === "user") {
      const meta = obj(p.internal_chat_message_metadata_passthrough);
      const turn = str(meta.root_turn_id) ?? str(meta.turn_id) ?? (ctx.turn as string | undefined);
      notePrompt(turn, d.timestamp, promptText(p.content), ctx, sink);
    } else if (type === "compacted" || (type === "event_msg" && p.type === "context_compacted")) {
      const t = parseTime(d.timestamp);
      if (t !== null) sink.compaction("codex", { t, session: (ctx.session as string | undefined) ?? ctx.path, trigger: null, pre: null });
    } else if (type === "token_usage_record") {
      ctx.hasRecords = true;
      const key = str(p.response_id) ?? `${str(p.turn_id) ?? ""}:${String(d.timestamp)}`;
      const turn = str(p.root_turn_id) ?? str(p.turn_id) ?? (ctx.turn as string | undefined);
      emitUsage(key, d.timestamp, obj(p.usage), turn, ctx, sink);
    } else if (type === "event_msg") {
      if (p.type === "task_started") {
        ctx.turn = str(p.root_turn_id) ?? str(p.turn_id) ?? ctx.turn;
      } else if (p.type === "user_message") {
        // Older Codex: no turn ids; each user message starts a new turn.
        if (!str(p.turn_id) && !ctx.hasTurnIds) ctx.turn = `${String(ctx.session ?? ctx.path)}#${(ctx.turnNo = num(ctx.turnNo) + 1)}`;
        notePrompt(ctx.turn as string | undefined, d.timestamp, promptText(p.message), ctx, sink);
      } else if (p.type === "token_count") {
        const t = parseTime(d.timestamp);
        if (p.rate_limits && t !== null) sink.noteLimits("codex", t, p.rate_limits);
        const info = obj(p.info);
        ctx.window = num(info.model_context_window) || ctx.window;
        if (ctx.hasRecords || !info.last_token_usage) return;
        const total = obj(info.total_token_usage).total_tokens;
        emitUsage(`${String(ctx.session ?? ctx.path)}:${String(total)}`, d.timestamp, obj(info.last_token_usage), ctx.turn as string | undefined, ctx, sink);
      }
    }
    if (str(p.turn_id) || str(p.root_turn_id)) ctx.hasTurnIds = true;
  },
};

function notePrompt(turn: string | undefined, ts: unknown, text: string | null, ctx: FileContext, sink: Sink): void {
  const t = parseTime(ts);
  if (!turn || t === null) return;
  sink.prompt("codex", {
    id: `codex:${turn}`,
    t,
    text,
    session: (ctx.session as string | undefined) ?? ctx.path,
    project: (ctx.project as string | undefined) ?? "codex",
  });
}

function emitUsage(key: string, ts: unknown, u: Record<string, unknown>, turn: string | undefined, ctx: FileContext, sink: Sink): void {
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
    prompt: turn ? `codex:${turn}` : undefined,
    window: num(ctx.window) || contextWindow(String(ctx.model ?? "")),
    branch: ctx.branch as string | undefined,
  });
}
