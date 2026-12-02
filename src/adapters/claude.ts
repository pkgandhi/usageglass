import { basename, dirname, join } from "node:path";
import type { Adapter } from "../types.js";
import { baseName, existingDirs, num, obj, parseTime, str } from "../util.js";

/**
 * Claude Code: ~/.claude/projects/<encoded-cwd>/<session>.jsonl (and subagent files below it).
 * Each assistant message carries `message.usage`; a streamed message is written once per
 * content block with the same message id, so records are keyed by message id + request id.
 */
export const claudeCode: Adapter = {
  id: "claude",
  label: "Claude Code",
  format: "jsonl",
  lineHints: ['"usage"'],

  roots({ home, env }) {
    const fromEnv = (env.CLAUDE_CONFIG_DIR ?? "").split(",").filter(Boolean).map((d) => join(d.trim(), "projects"));
    return existingDirs(home, [...fromEnv, join(home, ".claude", "projects"), join(home, ".config", "claude", "projects")]);
  },

  matches: (file) => file.endsWith(".jsonl"),

  line(d, ctx, sink) {
    const m = obj(d.message);
    const u = m.usage;
    const model = str(m.model);
    if (!u || typeof u !== "object" || !model || model.startsWith("<")) return; // "<synthetic>" = local, not a model call
    const t = parseTime(d.timestamp);
    if (t === null) return;
    const usage = obj(u);
    const cw = num(usage.cache_creation_input_tokens);
    const cc = obj(usage.cache_creation);
    const cw1 = num(cc.ephemeral_1h_input_tokens);
    const reported5m = cc.ephemeral_5m_input_tokens;
    const cw5 = typeof reported5m !== "number" || num(reported5m) + cw1 < cw ? Math.max(cw - cw1, 0) : num(reported5m);
    const id = str(m.id);
    const key = id ? `${id}:${str(d.requestId) ?? ""}` : str(d.uuid) ?? `${t}:${model}`;
    sink.emit("claude", {
      key,
      t,
      model: model.split("[")[0]!,
      project: baseName(d.cwd) ?? projectFromDir(ctx.topDir),
      session: str(d.sessionId) ?? basename(ctx.path, ".jsonl"),
      inp: num(usage.input_tokens),
      cw5,
      cw1,
      cr: num(usage.cache_read_input_tokens),
      out: num(usage.output_tokens),
      think: num(obj(usage.output_tokens_details).thinking_tokens),
      fast: usage.speed === "fast",
      sub: d.isSidechain === true,
    });
  },
};

/** "-Users-me-code-my-app" -> "app"-ish fallback when a line has no cwd. */
function projectFromDir(dir: string): string {
  const parts = dir.replace(/^-+/, "").split("-").filter(Boolean);
  return parts[parts.length - 1] ?? (basename(dirname(dir)) || "unknown");
}
