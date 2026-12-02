import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { append, fakeHome, jsonl, recs, storeFor, write } from "./helpers.js";

const msg = (id: string, out: number, extra: Record<string, unknown> = {}, usage: Record<string, unknown> = {}) => ({
  timestamp: "2026-12-01T12:00:00Z",
  sessionId: "c1",
  cwd: "/work/my-app",
  requestId: `req-${id}`,
  message: {
    id,
    model: "claude-opus-5-5",
    usage: { input_tokens: 10, cache_creation_input_tokens: 1000, cache_read_input_tokens: 0, output_tokens: out, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1000 }, ...usage },
  },
  ...extra,
});

test("a message streamed over several lines is counted once, with its final output", () => {
  const home = fakeHome();
  write(join(home, ".claude/projects/-work-my-app/s1.jsonl"), jsonl(msg("m1", 5), msg("m1", 500), { type: "user", message: { role: "user", content: "hi" } }));
  const s = storeFor(home);
  s.scan();
  const r = recs(s, "claude");
  assert.equal(r.length, 1);
  assert.equal(r[0]!.out, 500);
  assert.equal(r[0]!.cw1, 1000);
  assert.equal(r[0]!.project, "my-app");
  assert.ok(Math.abs(r[0]!.usd - 0.01804) < 1e-12);
});

test("a half-written line is skipped until it is complete, then counted once", () => {
  const home = fakeHome();
  const f = join(home, ".claude/projects/-work-my-app/s1.jsonl");
  const line = JSON.stringify(msg("m2", 7));
  write(f, jsonl(msg("m1", 1)) + line.slice(0, 60));
  const s = storeFor(home);
  s.scan();
  assert.equal(recs(s).length, 1);
  append(f, line.slice(60) + "\n");
  assert.equal(s.scan(), true);
  assert.equal(s.scan(), false, "nothing new on the second scan");
  assert.deepEqual(recs(s).map((r) => r.key), ["m1:req-m1", "m2:req-m2"]);
});

test("skips synthetic messages, flags subagents, and falls back to the folder name for the project", () => {
  const home = fakeHome();
  const synthetic = msg("m3", 1);
  synthetic.message.model = "<synthetic>";
  const noCwd: Record<string, unknown> = msg("m4", 9, { isSidechain: true });
  delete noCwd.cwd;
  write(join(home, ".claude/projects/-Users-me-code-dashboard/s.jsonl"), jsonl(synthetic, noCwd));
  const s = storeFor(home);
  s.scan();
  const r = recs(s);
  assert.equal(r.length, 1);
  assert.equal(r[0]!.sub, true);
  assert.equal(r[0]!.project, "dashboard");
});

test("cache writes without a TTL breakdown count as 5-minute writes", () => {
  const home = fakeHome();
  const m = msg("m5", 1, {}, { cache_creation: undefined, cache_creation_input_tokens: 400 });
  write(join(home, ".claude/projects/p/s.jsonl"), jsonl(m));
  const s = storeFor(home);
  s.scan();
  assert.equal(recs(s)[0]!.cw5, 400);
  assert.equal(recs(s)[0]!.cw1, 0);
});

test("a rewritten (shorter) file is re-read without double counting", () => {
  const home = fakeHome();
  const f = join(home, ".claude/projects/p/s.jsonl");
  write(f, jsonl(msg("a", 1), msg("b", 2), msg("c", 3)));
  const s = storeFor(home);
  s.scan();
  writeFileSync(f, jsonl(msg("a", 1)));
  s.scan();
  assert.equal(recs(s).length, 3, "earlier records are kept, none duplicated");
});

test("reads CLAUDE_CONFIG_DIR and subagent files in nested folders", () => {
  const home = fakeHome();
  const custom = join(home, "custom-claude");
  write(join(custom, "projects/p/session/subagents/agent-1.jsonl"), jsonl(msg("sub1", 3, { isSidechain: true })));
  const s = storeFor(home, { CLAUDE_CONFIG_DIR: custom });
  s.scan();
  assert.equal(recs(s).length, 1);
});
