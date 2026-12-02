import assert from "node:assert/strict";
import { utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fakeHome, recs, storeFor, write } from "./helpers.js";

const chat = (messages: object[]) => ({ sessionId: "g1", projectHash: "abc123def456", messages });
const turn = (id: string, model: string, tokens: object, ts = "2026-12-01T11:00:05Z") => ({ id, type: "gemini", timestamp: ts, model, tokens });

test("parses model turns: cached split from input, thoughts counted as output", () => {
  const home = fakeHome();
  write(join(home, ".gemini/tmp/abc123def456/chats/session-1.json"), JSON.stringify(chat([
    { id: "u1", type: "user", timestamp: "2026-12-01T11:00:00Z", content: "hi" },
    turn("m1", "gemini-2.5-pro", { input: 5000, output: 300, cached: 2000, thoughts: 120, tool: 0, total: 5420 }),
    turn("m2", "gemini-2.5-flash", { input: 6000, output: 50, cached: 5000, thoughts: 0, tool: 10, total: 6060 }, "2026-12-01T11:01:05Z"),
  ])));
  const s = storeFor(home);
  s.scan();
  assert.deepEqual(
    recs(s, "gemini").map((r) => [r.model, r.project, r.inp, r.cr, r.out, r.think]),
    [["gemini-2.5-pro", "gemini-abc123de", 3000, 2000, 420, 120], ["gemini-2.5-flash", "gemini-abc123de", 1010, 5000, 50, 0]],
  );
});

test("a chat file rewritten with a new turn adds only that turn", () => {
  const home = fakeHome();
  const f = join(home, ".gemini/tmp/h/chats/session-1.json");
  const msgs = [turn("m1", "gemini-2.5-pro", { input: 100, output: 10, cached: 0, thoughts: 0 })];
  write(f, JSON.stringify(chat(msgs)));
  const s = storeFor(home);
  s.scan();
  msgs.push(turn("m2", "gemini-2.5-pro", { input: 200, output: 20, cached: 0, thoughts: 0 }, "2026-12-01T11:02:00Z"));
  writeFileSync(f, JSON.stringify(chat(msgs)));
  utimesSync(f, new Date(), new Date(Date.now() + 5000));
  s.scan();
  assert.equal(recs(s).length, 2);
});

test("a file caught mid-write is retried on the next scan; other JSON files are ignored", () => {
  const home = fakeHome();
  const f = join(home, ".gemini/tmp/h/chats/session-2.json");
  write(f, '{"sessionId":"g2","messages":[{"id":"m1"');
  write(join(home, ".gemini/tmp/h/logs.json"), JSON.stringify(chat([turn("x", "gemini-2.5-pro", { input: 1, output: 1 })])));
  const s = storeFor(home);
  s.scan();
  assert.equal(recs(s).length, 0);
  writeFileSync(f, JSON.stringify({ sessionId: "g2", messages: [turn("m1", "gemini-2.5-pro", { input: 50, output: 5 })] }));
  s.scan();
  assert.equal(recs(s).length, 1);
});
