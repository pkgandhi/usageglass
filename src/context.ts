/**
 * Context window sizes (input tokens) by model-id prefix, longest match wins. Used to show how
 * full a session's context got. Codex logs its own window, which takes precedence. Unknown
 * models get no window rather than a guess.
 */
const WINDOWS: [string, number][] = [
  // Current Claude models: 1M.
  ["claude-fable-", 1_000_000],
  ["claude-mythos-", 1_000_000],
  ["claude-opus-5", 1_000_000],
  ["claude-opus-4-8", 1_000_000],
  ["claude-opus-4-7", 1_000_000],
  ["claude-opus-4-6", 1_000_000],
  ["claude-sonnet-5", 1_000_000],
  ["claude-sonnet-4-6", 1_000_000],
  ["claude-haiku-5", 1_000_000],
  // Older Claude models: 200K (Claude Code marks 1M variants with a "[1m]" suffix).
  ["claude-opus-4-5", 200_000],
  ["claude-sonnet-4-5", 200_000],
  ["claude-haiku-4-5", 200_000],
  ["claude-opus-4-1", 200_000],
  ["claude-opus-4-2", 200_000],
  ["claude-opus-4-0", 200_000],
  ["claude-opus-4-", 200_000],
  ["claude-sonnet-4-", 200_000],
  ["claude-3", 200_000],
  ["gemini-2.5-", 1_048_576],
  ["gemini-3", 1_048_576],
];

export function contextWindow(model: string): number | undefined {
  let best: [string, number] | undefined;
  for (const w of WINDOWS) if (model.startsWith(w[0]) && (!best || w[0].length > best[0].length)) best = w;
  return best?.[1];
}
