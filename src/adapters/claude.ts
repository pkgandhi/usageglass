import { basename, dirname, join } from "node:path";
import { contextWindow } from "../context.js";
import type { Adapter, FileContext } from "../types.js";
import { baseName, existingDirs, num, obj, parseTime, promptText, str } from "../util.js";

/**
 * Claude Code: ~/.claude/projects/<encoded-cwd>/<session>.jsonl (and subagent files below it).
 * Each assistant message carries `message.usage`; a streamed message is written once per
 * content block with the same message id, so records are keyed by message id + request id.
 *
 * Prompts: user lines carry a `promptId` (subagent lines carry their parent's). Assistant lines
 * don't, so we follow `parentUuid` back to the nearest line that had one.
 */
export const claudeCode: Adapter = {
  id: "claude",
  label: "Claude Code",
  format: "jsonl",
  lineHints: ['"usage"', '"promptId"', '"compact_boundary"'],

  roots({ home, env }) {
    const fromEnv = (env.CLAUDE_CONFIG_DIR ?? "").split(",").filter(Boolean).map((d) => join(d.trim(), "projects"));
    return existingDirs(home, [...fromEnv, join(home, ".claude", "projects"), join(home, ".config", "claude", "projects")]);
  },

  matches: (file) => file.endsWith(".jsonl"),

  line(d, ctx, sink) {
    const promptId = resolvePrompt(d, ctx);
    const t = parseTime(d.timestamp);
    if (t === null) return;
    const project = baseName(d.cwd) ?? projectFromDir(ctx.topDir);
    const session = str(d.sessionId) ?? basename(ctx.path, ".jsonl");

    if (d.type === "system" && d.subtype === "compact_boundary") {
      const cm = obj(d.compactMetadata);
      sink.compaction("claude", { t, session, trigger: str(cm.trigger) ?? null, pre: num(cm.preTokens) || null });
      return;
    }

    if (d.type === "user") {
      if (!promptId) return;
      const m = obj(d.message);
      // Subagent lines share their parent's promptId; only the real user prompt supplies text.
      const text = d.isMeta || d.isSidechain ? null : promptText(m.content);
      sink.prompt("claude", { id: `claude:${promptId}`, t, text, session, project });
      return;
    }

    const m = obj(d.message);
    const u = m.usage;
    const model = str(m.model);
    if (!u || typeof u !== "object" || !model || model.startsWith("<")) return; // "<synthetic>" = local, not a model call
    const usage = obj(u);
    const cw = num(usage.cache_creation_input_tokens);
    const cc = obj(usage.cache_creation);
    const cw1 = num(cc.ephemeral_1h_input_tokens);
    const reported5m = cc.ephemeral_5m_input_tokens;
    const cw5 = typeof reported5m !== "number" || num(reported5m) + cw1 < cw ? Math.max(cw - cw1, 0) : num(reported5m);
    const id = str(m.id);
    const base = model.split("[")[0]!;
    const key = id ? `${id}:${str(d.requestId) ?? ""}` : str(d.uuid) ?? `${t}:${model}`;
    sink.emit("claude", {
      key,
      t,
      model: base,
      project,
      session,
      inp: num(usage.input_tokens),
      cw5,
      cw1,
      cr: num(usage.cache_read_input_tokens),
      out: num(usage.output_tokens),
      think: num(obj(usage.output_tokens_details).thinking_tokens),
      fast: usage.speed === "fast",
      sub: d.isSidechain === true,
      prompt: promptId ? `claude:${promptId}` : undefined,
      thread: str(d.agentId),
      window: /\[1m\]/i.test(model) ? 1_000_000 : contextWindow(base),
      branch: branchName(d.gitBranch),
    });
  },
};

const MAX_LINKS = 4000;

/** The promptId for this line: its own, or inherited through parentUuid, or the file's latest. */
function resolvePrompt(d: Record<string, unknown>, ctx: FileContext): string | undefined {
  const links = (ctx.links ??= new Map<string, string>()) as Map<string, string>;
  const own = str(d.promptId);
  const parent = str(d.parentUuid);
  const pid = own ?? (parent ? links.get(parent) : undefined) ?? (ctx.lastPrompt as string | undefined);
  const uuid = str(d.uuid);
  if (uuid && pid) {
    links.set(uuid, pid);
    if (links.size > MAX_LINKS) links.delete(links.keys().next().value!); // chains are local; keep memory bounded
  }
  if (own) ctx.lastPrompt = own;
  return pid;
}

/** A real branch name; "HEAD" means a detached checkout (or no repo), which says nothing. */
function branchName(x: unknown): string | undefined {
  const b = str(x);
  return b && b !== "HEAD" ? b : undefined;
}

/** "-Users-me-code-my-app" -> "app"-ish fallback when a line has no cwd. */
function projectFromDir(dir: string): string {
  const parts = dir.replace(/^-+/, "").split("-").filter(Boolean);
  return parts[parts.length - 1] ?? (basename(dirname(dir)) || "unknown");
}
