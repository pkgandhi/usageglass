import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { promptText } from "../src/util.js";
import { fakeHome, jsonl, recs, storeFor, write } from "./helpers.js";

// ---------------------------------------------------------------- Claude Code
const user = (uuid: string, parentUuid: string | null, promptId: string, content: unknown, extra: object = {}) => ({
  type: "user", uuid, parentUuid, promptId, timestamp: "2026-12-01T12:00:00Z", sessionId: "c1", cwd: "/work/app",
  message: { role: "user", content }, ...extra,
});
const reply = (uuid: string, parentUuid: string, id: string, out: number, extra: object = {}) => ({
  type: "assistant", uuid, parentUuid, timestamp: "2026-12-01T12:00:05Z", sessionId: "c1", cwd: "/work/app", requestId: `r-${id}`,
  message: { id, model: "claude-opus-5-5", usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: out } },
  ...extra,
});

test("claude: responses inherit the prompt through parentUuid, including tool loops and subagents", () => {
  const home = fakeHome();
  const dir = join(home, ".claude/projects/-work-app");
  write(join(dir, "c1.jsonl"), jsonl(
    user("u1", null, "P1", "Add pagination"),
    reply("a1", "u1", "m1", 100),
    user("t1", "a1", "P1", [{ type: "tool_result", tool_use_id: "x", content: "ok" }]), // tool result: same prompt, no text
    reply("a2", "t1", "m2", 200),
    user("u2", "a2", "P2", "<command-name>/clear</command-name>"), // a command: prompt without text
    reply("a3", "u2", "m3", 50),
  ));
  // A subagent's file: its lines carry the parent prompt's id.
  write(join(dir, "c1/subagents/agent-1.jsonl"), jsonl(
    user("s1", null, "P1", "You are a subagent. Do X.", { isSidechain: true, agentId: "ag1" }),
    reply("sa1", "s1", "m4", 300, { isSidechain: true, agentId: "ag1" }),
  ));
  const s = storeFor(home);
  s.scan();
  const by = new Map<string | undefined, number>();
  for (const r of recs(s, "claude")) by.set(r.prompt, (by.get(r.prompt) ?? 0) + r.out);
  assert.deepEqual([...by.entries()].sort(), [["claude:P1", 600], ["claude:P2", 50]]);
  assert.equal(s.prompts.get("claude:P1")!.text, "Add pagination"); // not the subagent's instructions
  assert.equal(s.prompts.get("claude:P2")!.text, null);
  assert.equal(recs(s, "claude").find((r) => r.out === 300)!.thread, "ag1");
  const d = JSON.parse(s.json);
  assert.equal(d.prompts.length, 2);
  assert.ok(d.records.every((r: number[]) => r[14]! >= 0));
});

test("claude: a message typed mid-turn doesn't take over the responses still answering the earlier prompt", () => {
  const home = fakeHome();
  write(join(home, ".claude/projects/-work-app/c1.jsonl"), jsonl(
    user("u1", null, "P1", "build the feature"),
    reply("a1", "u1", "m1", 100),
    user("u2", null, "P2", "also check the docs"), // queued while P1 is still running
    reply("a2", "a1", "m2", 200),                   // continues P1's chain
    reply("a3", "u2", "m3", 30),                    // answers P2
  ));
  const s = storeFor(home);
  s.scan();
  assert.deepEqual(recs(s, "claude").map((r) => [r.out, r.prompt]), [[100, "claude:P1"], [200, "claude:P1"], [30, "claude:P2"]]);
});

test("claude: a prompt split across scans keeps its link", () => {
  const home = fakeHome();
  const f = join(home, ".claude/projects/-work-app/c1.jsonl");
  write(f, jsonl(user("u1", null, "P1", "first")));
  const s = storeFor(home);
  s.scan();
  write(f, jsonl(user("u1", null, "P1", "first"), reply("a1", "u1", "m1", 10)));
  s.scan();
  assert.equal(recs(s)[0]!.prompt, "claude:P1");
});

// ---------------------------------------------------------------- Codex
const codexUsage = { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 10, reasoning_output_tokens: 0 };

test("codex: usage records link to the user message of their turn; injected context is not the prompt", () => {
  const home = fakeHome();
  const um = (text: string, turn: string) => ({
    timestamp: "2026-11-10T22:43:36Z", type: "response_item",
    payload: { type: "message", role: "user", content: [{ type: "input_text", text }], internal_chat_message_metadata_passthrough: { turn_id: turn } },
  });
  write(join(home, ".codex/sessions/2026/11/10/rollout-a.jsonl"), jsonl(
    { timestamp: "2026-11-10T22:43:34Z", type: "session_meta", payload: { id: "s1", cwd: "/work/api" } },
    { timestamp: "2026-11-10T22:43:35Z", type: "event_msg", payload: { type: "task_started", turn_id: "T1" } },
    { timestamp: "2026-11-10T22:43:35Z", type: "turn_context", payload: { model: "gpt-6-luna", turn_id: "T1" } },
    um("<environment_context>\n  <cwd>/work/api</cwd>", "T1"),
    um("why is the build slow?", "T1"),
    { timestamp: "2026-11-10T22:43:37Z", type: "token_usage_record", payload: { response_id: "r1", turn_id: "T1", usage: codexUsage } },
    { timestamp: "2026-11-10T22:43:38Z", type: "token_usage_record", payload: { response_id: "r2", turn_id: "T1", usage: codexUsage } },
  ));
  const s = storeFor(home);
  s.scan();
  assert.deepEqual(recs(s, "codex").map((r) => r.prompt), ["codex:T1", "codex:T1"]);
  assert.equal(s.prompts.get("codex:T1")!.text, "why is the build slow?");
});

test("codex: older logs without turn ids start a prompt at each user message", () => {
  const home = fakeHome();
  const msg = (text: string, ts: string) => ({ timestamp: ts, type: "event_msg", payload: { type: "user_message", message: text } });
  const count = (total: number, ts: string) => ({ timestamp: ts, type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { total_tokens: total }, last_token_usage: codexUsage } } });
  write(join(home, ".codex/sessions/2025/01/01/rollout-old.jsonl"), jsonl(
    { timestamp: "2025-01-01T10:00:00Z", type: "session_meta", payload: { id: "old", cwd: "/work/x" } },
    msg("first", "2025-01-01T10:00:01Z"), count(1010, "2025-01-01T10:00:02Z"), count(2020, "2025-01-01T10:00:03Z"),
    msg("second", "2025-01-01T10:01:00Z"), count(3030, "2025-01-01T10:01:02Z"),
  ));
  const s = storeFor(home);
  s.scan();
  const r = recs(s, "codex");
  assert.equal(r.length, 3);
  assert.equal(r[0]!.prompt, r[1]!.prompt);
  assert.notEqual(r[1]!.prompt, r[2]!.prompt);
  assert.deepEqual([s.prompts.get(r[0]!.prompt!)!.text, s.prompts.get(r[2]!.prompt!)!.text], ["first", "second"]);
});

// ---------------------------------------------------------------- Gemini CLI
test("gemini: model turns belong to the user message before them", () => {
  const home = fakeHome();
  const tok = { input: 100, output: 10, cached: 0, thoughts: 0, tool: 0 };
  write(join(home, ".gemini/tmp/h/chats/session-1.json"), JSON.stringify({ sessionId: "g1", messages: [
    { id: "u1", type: "user", timestamp: "2026-12-01T11:00:00Z", content: [{ text: "explain this" }] },
    { id: "m1", type: "gemini", timestamp: "2026-12-01T11:00:05Z", model: "gemini-2.5-pro", tokens: tok },
    { id: "m2", type: "gemini", timestamp: "2026-12-01T11:00:09Z", model: "gemini-2.5-pro", tokens: tok },
    { id: "u2", type: "user", timestamp: "2026-12-01T11:01:00Z", content: "thanks" },
    { id: "m3", type: "gemini", timestamp: "2026-12-01T11:01:05Z", model: "gemini-2.5-pro", tokens: tok },
  ] }));
  const s = storeFor(home);
  s.scan();
  assert.deepEqual(recs(s, "gemini").map((r) => r.prompt), ["gemini:g1:u1", "gemini:g1:u1", "gemini:g1:u2"]);
  assert.equal(s.prompts.get("gemini:g1:u1")!.text, "explain this");
});

// ---------------------------------------------------------------- text and privacy
test("prompt text: collapses whitespace, truncates, and skips injected or empty text", () => {
  assert.equal(promptText("  fix\n\n the   bug "), "fix the bug");
  assert.equal(promptText([{ type: "text", text: "<system-reminder>x</system-reminder>" }, { type: "text", text: "real one" }]), "real one");
  assert.equal(promptText("<command-name>/clear</command-name>"), null);
  assert.equal(promptText([{ type: "tool_result", content: "x" }]), null);
  assert.equal(promptText(""), null);
  const long = promptText("x".repeat(1000))!;
  assert.equal(long.length, 280);
  assert.ok(long.endsWith("…"));
});

test("--hide-prompts leaves prompt text out of the payload but keeps the costs", async () => {
  const { Store } = await import("../src/store.js");
  const { Pricing } = await import("../src/pricing.js");
  const { ADAPTERS } = await import("../src/adapters/index.js");
  const home = fakeHome();
  write(join(home, ".claude/projects/-work-app/c1.jsonl"), jsonl(user("u1", null, "P1", "secret plans"), reply("a1", "u1", "m1", 10)));
  const s = new Store({ adapters: ADAPTERS, pricing: new Pricing(), host: { home, env: {} }, hidePrompts: true });
  s.scan();
  assert.ok(!s.json.includes("secret plans"));
  const d = JSON.parse(s.json);
  assert.equal(d.hidePrompts, true);
  assert.equal(d.prompts.length, 1);
  assert.equal(d.records[0][14], 0);
});
