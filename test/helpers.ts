import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after } from "node:test";
import { ADAPTERS } from "../src/adapters/index.js";
import { Pricing } from "../src/pricing.js";
import { Store } from "../src/store.js";

/** A throwaway home directory; removed when the test file finishes. */
export function fakeHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "usageglass-test-"));
  after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function write(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

export function append(file: string, text: string): void {
  appendFileSync(file, text);
}

export const jsonl = (...objs: unknown[]): string => objs.map((o) => JSON.stringify(o)).join("\n") + "\n";

export function storeFor(home: string, env: Record<string, string> = {}, pricing = new Pricing()): Store {
  return new Store({ adapters: ADAPTERS, pricing, host: { home, env } });
}

/** Records for one tool, sorted by time. */
export function recs(store: Store, tool?: string) {
  return [...store.records.values()].filter((r) => !tool || r.tool === tool).sort((a, b) => a.t - b.t);
}
