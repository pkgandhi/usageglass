#!/usr/bin/env node
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { AddressInfo } from "node:net";
import { ADAPTERS } from "./adapters/index.js";
import { loadDemo } from "./demo.js";
import { loadPriceFile, Pricing } from "./pricing.js";
import { DASHBOARD_HTML, VERSION } from "./generated/assets.js";
import { createDashboardServer } from "./server.js";
import { Store } from "./store.js";

const HELP = `usageglass ${VERSION}
Local, live dashboard of your AI coding agent usage (Claude Code, Codex, Gemini CLI).
Reads the session logs those tools already write; nothing leaves your machine.

Usage: usageglass [options]

Options:
  -p, --port <n>           Port to serve on (default 8765; tries the next ones if busy)
      --interval <sec>     Seconds between log scans (default 2)
      --block-limit <usd>  Your budget per 5-hour window, drawn on the charts
      --weekly-limit <usd> Your budget per rolling 7 days
      --prices <file>      Extra model prices (default: ${defaultPricesFile()})
      --demo               Show synthetic demo data instead of your logs
      --no-open            Don't open a browser tab
  -v, --version            Print the version
  -h, --help               Show this help

Environment: CLAUDE_CONFIG_DIR, CODEX_HOME, GEMINI_DIR override where logs are read from.
`;

function defaultPricesFile(): string {
  const base = process.platform === "win32"
    ? process.env.APPDATA || join(homedir(), "AppData", "Roaming")
    : process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(base, "usageglass", "prices.json");
}

function fail(msg: string): never {
  console.error(`usageglass: ${msg}\nRun "usageglass --help" for usage.`);
  process.exit(2);
}

function positive(name: string, v: string | undefined): number | null {
  if (v === undefined) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) fail(`--${name} must be a positive number, got "${v}"`);
  return n;
}

function openBrowser(url: string): void {
  const [cmd, args] =
    process.platform === "darwin" ? ["open", [url]]
    : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]]
    : ["xdg-open", [url]];
  try {
    const child = spawn(cmd as string, args as string[], { stdio: "ignore", detached: true, windowsHide: true });
    child.on("error", () => {}); // no browser available: the URL is printed anyway
    child.unref();
  } catch {
    /* ignore */
  }
}

async function main(): Promise<void> {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        port: { type: "string", short: "p" },
        interval: { type: "string" },
        "block-limit": { type: "string" },
        "weekly-limit": { type: "string" },
        prices: { type: "string" },
        demo: { type: "boolean" },
        "no-open": { type: "boolean" },
        version: { type: "boolean", short: "v" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (e) {
    fail((e as Error).message);
  }
  if (values.help) return void process.stdout.write(HELP);
  if (values.version) return void console.log(VERSION);

  const explicitPort = values.port !== undefined;
  const port = explicitPort ? positive("port", values.port)! : 8765;
  if (!Number.isInteger(port) || port > 65535) fail(`--port must be an integer from 1 to 65535`);
  const interval = positive("interval", values.interval) ?? 2;
  const budgets = { block: positive("block-limit", values["block-limit"]), weekly: positive("weekly-limit", values["weekly-limit"]) };

  const pricesFile = values.prices ?? defaultPricesFile();
  let pricing: Pricing;
  try {
    const overrides = loadPriceFile(pricesFile);
    if (values.prices && !Object.keys(overrides).length) fail(`prices file not found or empty: ${pricesFile}`);
    pricing = new Pricing(overrides);
  } catch (e) {
    fail((e as Error).message);
  }

  const demo = !!values.demo;
  const store = new Store({
    adapters: demo ? [] : ADAPTERS,
    pricing,
    host: { home: homedir(), env: process.env },
    budgets,
    pricesFile,
    appVersion: VERSION,
    demo,
  });

  const t0 = Date.now();
  if (demo) {
    loadDemo(store);
    console.log(`Demo mode: ${store.records.size.toLocaleString()} synthetic responses (your logs are not read).`);
  } else {
    store.scan();
    for (const s of Object.values(store.sources)) {
      console.log(`  ${s.label.padEnd(12)} ${String(s.files).padStart(5)} files  ${s.roots.join(", ") || "(not found)"}`);
    }
    console.log(`Indexed ${store.records.size.toLocaleString()} model responses in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    if (store.unpriced.size) console.log(`No price for: ${[...store.unpriced].sort().join(", ")} (add to ${pricesFile})`);
    const timer = setInterval(() => {
      try {
        store.scan();
      } catch (e) {
        console.error("scan error:", (e as Error).message);
      }
    }, interval * 1000);
    timer.unref();
  }

  const server = createDashboardServer(store, DASHBOARD_HTML);
  const bound = await listen(server, port, explicitPort ? 1 : 10);
  const url = `http://127.0.0.1:${bound}`;
  console.log(`Dashboard: ${url}   (Ctrl+C to stop)`);
  if (!values["no-open"]) openBrowser(url);

  const stop = () => server.close(() => process.exit(0));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

function listen(server: ReturnType<typeof createDashboardServer>, port: number, attempts: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const tryPort = (p: number, left: number) => {
      const onError = (e: NodeJS.ErrnoException) => {
        server.off("listening", onListening);
        if (e.code === "EADDRINUSE" && left > 1) tryPort(p + 1, left - 1);
        else reject(e.code === "EADDRINUSE" ? new Error(`port ${p} is already in use (pick another with --port)`) : e);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve((server.address() as AddressInfo).port);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(p, "127.0.0.1");
    };
    tryPort(port, attempts);
  });
}

main().catch((e: Error) => {
  console.error(`usageglass: ${e.message}`);
  process.exit(1);
});
