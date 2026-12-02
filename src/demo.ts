import type { Store } from "./store.js";

/** Deterministic PRNG so demo screenshots are reproducible for a given day. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PROJECTS = ["api-server", "web-app", "infra", "docs-site", "ml-pipeline"];
const TOOLS: { id: string; weight: number; models: [string, number][] }[] = [
  { id: "claude", weight: 0.55, models: [["claude-opus-5-5", 0.7], ["claude-sonnet-5-5", 0.25], ["claude-haiku-5-5", 0.05]] },
  { id: "codex", weight: 0.33, models: [["gpt-6.1-sol", 0.7], ["gpt-6-luna", 0.3]] },
  { id: "gemini", weight: 0.12, models: [["gemini-2.5-pro", 1]] },
];

const BRANCHES = ["main", "feat/pagination", "fix/flaky-retry", "chore/release-ci", "feat/dark-mode"];
const WINDOWS: Record<string, number> = { claude: 1_000_000, codex: 400_000, gemini: 1_048_576 };

const PROMPTS = [
  "Add pagination to the list endpoint and update the tests",
  "Why does the build fail on CI but not locally?",
  "Refactor the auth middleware to use the new session store",
  "Write a migration that backfills the created_at column",
  "Fix the flaky retry test",
  "Explain how the job scheduler picks the next task",
  "Add a dark mode toggle to the settings page",
  "Profile the import script; it got 3x slower this week",
  "Rename the config options and keep the old names working",
  "Review this diff for edge cases",
  "Set up the release workflow for tagged builds",
  "Summarize what changed since the last release",
];

function pick<T>(rand: () => number, items: [T, number][]): T {
  let r = rand() * items.reduce((s, [, w]) => s + w, 0);
  for (const [v, w] of items) if ((r -= w) <= 0) return v;
  return items[items.length - 1]![0];
}

/** Fills the store with ~30 days of plausible, entirely synthetic usage. */
export function loadDemo(store: Store, now = Date.now()): void {
  const day0 = new Date(now);
  day0.setHours(0, 0, 0, 0);
  const rand = mulberry32(Math.floor(day0.getTime() / 864e5));
  let sessionNo = 0;

  for (let back = 29; back >= 0; back--) {
    const day = new Date(day0);
    day.setDate(day.getDate() - back);
    const weekend = day.getDay() === 0 || day.getDay() === 6;
    const sessions = weekend ? Math.floor(rand() * 2) : 2 + Math.floor(rand() * 4);
    for (let s = 0; s < sessions; s++) {
      const hour = pick(rand, [[9, 2], [10, 3], [11, 3], [13, 2], [14, 3], [15, 3], [16, 2], [17, 1], [21, 1], [22, 1]]);
      let t = day.getTime() + hour * 36e5 + Math.floor(rand() * 50) * 6e4;
      if (t > now) continue;
      const tool = pick(rand, TOOLS.map((x) => [x, x.weight] as [typeof x, number]));
      const model = pick(rand, tool.models);
      const project = PROJECTS[Math.floor(rand() * PROJECTS.length)]!;
      const session = `demo-${++sessionNo}`;
      let context = 12_000 + Math.floor(rand() * 8_000);
      // Most sessions are short; some run long enough to grow a big context and get compacted.
      const long = rand() < 0.12;
      const turns = 5 + Math.floor(rand() * 35) + (long ? 70 : 0);
      const branch = BRANCHES[Math.floor(rand() * BRANCHES.length)]!;
      let prompt = "", promptLeft = 0, promptNo = 0, expired = false;
      for (let i = 0; i < turns && t <= now; i++) {
        if (promptLeft-- <= 0) {
          prompt = `${tool.id}:${session}:p${++promptNo}`;
          promptLeft = Math.floor(rand() * 6);
          store.prompt(tool.id, { id: prompt, t: t - 4000, text: PROMPTS[Math.floor(rand() * PROMPTS.length)]!, session, project });
        }
        const fresh = 300 + Math.floor(rand() * 4_000);
        const out = 80 + Math.floor(rand() ** 2 * 6_000);
        const think = Math.floor(out * rand() * 0.5);
        const sub = tool.id === "claude" && rand() < 0.08;
        // Claude: now and then the cache is lost (a long pause, or a changed prefix) and the
        // whole context is written again.
        const lost = tool.id === "claude" && i > 0 && !sub && (expired || rand() < 0.015);
        expired = false;
        const first = i === 0 || lost;
        store.emit(tool.id, {
          key: `${session}:${i}`,
          t,
          model,
          project,
          session,
          inp: tool.id === "claude" ? 3 : first ? context : fresh,
          cw5: 0,
          cw1: tool.id === "claude" ? (first ? context + (i ? fresh : 0) : fresh + out) : 0,
          cr: first ? 0 : context,
          out,
          think,
          sub,
          prompt,
          thread: sub ? `${session}:agent` : undefined,
          window: WINDOWS[tool.id],
          branch,
        });
        context += long ? 2 * (fresh + out) : fresh + out;
        if (context > 420_000) {
          store.compaction(tool.id, { t: t + 10_000, session, trigger: "auto", pre: context });
          context = 25_000 + Math.floor(rand() * 10_000);
          expired = tool.id === "claude"; // the summary is a new prompt prefix: written to cache again
        }
        t += (20 + Math.floor(rand() * 160)) * 1000;
        if (tool.id === "claude" && rand() < 0.03) {
          t += 65 * 6e4; // a long break: the next turn finds the cache expired
          expired = true;
        }
      }
    }
  }
  // An earlier reading in the same windows, so the dashboard can show the pace.
  store.noteLimits("codex", now - 54 * 6e4, {
    plan_type: "plus",
    primary: { used_percent: 17, window_minutes: 300, resets_at: Math.floor((now + 2.2 * 36e5) / 1000) },
    secondary: { used_percent: 15, window_minutes: 10080, resets_at: Math.floor((now + 3.4 * 864e5) / 1000) },
  });
  store.noteLimits("codex", now - 4 * 6e4, {
    plan_type: "plus",
    primary: { used_percent: 42, window_minutes: 300, resets_at: Math.floor((now + 2.2 * 36e5) / 1000) },
    secondary: { used_percent: 18, window_minutes: 10080, resets_at: Math.floor((now + 3.4 * 864e5) / 1000) },
  });
  store.commit();
}
