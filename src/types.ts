/** One model response, normalized across harnesses. Token fields are counts. */
export interface UsageEvent {
  /** Unique per model response; re-emitting the same key replaces the earlier record. */
  key: string;
  /** Epoch milliseconds. */
  t: number;
  model: string;
  project: string;
  session: string;
  /** Uncached input tokens. */
  inp: number;
  /** Cache writes (5-minute TTL, or the harness's only cache-write kind). */
  cw5: number;
  /** Cache writes (1-hour TTL, Anthropic only). */
  cw1: number;
  /** Cache reads. */
  cr: number;
  /** Output tokens, including reasoning/thinking. */
  out: number;
  /** Reasoning/thinking portion of `out`. */
  think: number;
  fast?: boolean;
  /** Produced by a subagent (Claude Code sidechain). */
  sub?: boolean;
  /** Id of the user prompt that led to this response (see `Sink.prompt`). */
  prompt?: string;
  /** Separate conversation thread within a session (e.g. a subagent), for cache analysis. */
  thread?: string;
  /** The model's context window in tokens, if known. */
  window?: number;
  /** Git branch the session was on, if logged. */
  branch?: string;
}

/** The harness shrank a session's context (compaction / summarization). */
export interface CompactionInfo {
  t: number;
  session: string;
  /** "auto" or "manual" if logged. */
  trigger: string | null;
  /** Context size just before, if logged. */
  pre: number | null;
}

/** A prompt the user typed, which may lead to many model responses. */
export interface PromptInfo {
  /** Unique, stable id; responses reference it via `UsageEvent.prompt`. */
  id: string;
  /** Epoch ms when the prompt was sent. */
  t: number;
  /** The prompt text if the log has it (truncated), else null. */
  text: string | null;
  session: string;
  project: string;
}

export interface RateWindow {
  label: string;
  /** Percent of the window used, 0-100, as reported by the harness. */
  used: number;
  minutes: number;
  /** Epoch ms when the window resets, if reported. */
  resets: number | null;
}

export interface LimitSnapshot {
  /** Epoch ms of the log line the snapshot came from. */
  seen: number;
  plan: string | null;
  windows: RateWindow[];
}

/** Where adapters send what they parse. */
export interface Sink {
  emit(tool: string, ev: UsageEvent): void;
  prompt(tool: string, p: PromptInfo): void;
  compaction(tool: string, c: CompactionInfo): void;
  noteLimits(tool: string, t: number, raw: unknown): void;
}

/** Process environment, injectable for tests. */
export interface HostEnv {
  home: string;
  env: Record<string, string | undefined>;
}

/** Mutable per-file state an adapter can use while reading a JSONL file line by line. */
export interface FileContext {
  path: string;
  /** Root-relative top-level directory name (Claude Code encodes the project path in it). */
  topDir: string;
  [key: string]: unknown;
}

export interface Adapter {
  id: string;
  label: string;
  /** Directories to search; only existing ones are returned. */
  roots(host: HostEnv): string[];
  /** Whether a file under a root belongs to this adapter. */
  matches(file: string): boolean;
  /**
   * "jsonl": append-only, read incrementally line by line via `line`.
   * "json": rewritten in place, re-parsed whole when it changes via `document`.
   */
  format: "jsonl" | "json";
  /** Cheap substring filter: a JSONL line is parsed only if it contains one of these. */
  lineHints?: string[];
  line?(obj: Record<string, unknown>, ctx: FileContext, sink: Sink): void;
  document?(data: unknown, file: string, sink: Sink): void;
}
