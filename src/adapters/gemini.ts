import { basename, dirname, join } from "node:path";
import { contextWindow } from "../context.js";
import type { Adapter } from "../types.js";
import { baseName, existingDirs, isObj, num, obj, parseTime, promptText, str } from "../util.js";

/**
 * Gemini CLI: ~/.gemini/tmp/<project-hash>/chats/session-*.json, one JSON document per chat
 * that the CLI rewrites in place. Model turns carry
 * `tokens: { input, output, cached, thoughts, tool, total }`.
 *
 * Gemini API convention: input (prompt) includes cached tokens; thoughts are billed as output
 * but reported separately from it.
 *
 * Prompts: each "user" message starts a prompt; the model turns after it belong to it.
 */
export const geminiCli: Adapter = {
  id: "gemini",
  label: "Gemini CLI",
  format: "json",

  roots({ home, env }) {
    return existingDirs(home, [join(env.GEMINI_DIR || join(home, ".gemini"), "tmp")]);
  },

  matches: (file) => file.endsWith(".json") && basename(dirname(file)) === "chats",

  document(data, file, sink) {
    const meta = isObj(data) ? data : {};
    const msgs = Array.isArray(data) ? data : Array.isArray(meta.messages) ? meta.messages : [];
    const session = str(meta.sessionId) ?? basename(file, ".json");
    const hash = str(meta.projectHash) ?? basename(dirname(dirname(file)));
    const project = baseName(meta.projectRoot) ?? baseName(meta.cwd) ?? `gemini-${hash.slice(0, 8)}`;
    let prompt: string | undefined;
    msgs.forEach((raw: unknown, i: number) => {
      const m = obj(raw);
      const t = parseTime(m.timestamp) ?? parseTime(meta.lastUpdated);
      if (t === null) return;
      if (m.type === "user") {
        const content = Array.isArray(m.content) ? m.content.map((p) => ({ type: "text", text: obj(p).text })) : m.content;
        prompt = `gemini:${session}:${str(m.id) ?? i}`;
        sink.prompt("gemini", { id: prompt, t, text: promptText(content), session, project });
        return;
      }
      const tok = m.tokens;
      if (!isObj(tok)) return;
      const cached = num(tok.cached);
      const thoughts = num(tok.thoughts);
      const inputTokens = num(tok.input) + num(tok.tool);
      const model = str(m.model) ?? "gemini-unknown";
      sink.emit("gemini", {
        key: `gemini:${session}:${str(m.id) ?? i}`,
        t,
        model,
        window: contextWindow(model),
        project,
        session,
        inp: Math.max(inputTokens - cached, 0),
        cw5: 0,
        cw1: 0,
        cr: cached,
        out: num(tok.output) + thoughts,
        think: thoughts,
        prompt,
      });
    });
  },
};
