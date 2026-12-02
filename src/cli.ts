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
import { desktopNotify, Notifier } from "./notify.js";
import { createDashboardServer } from "./server.js";
import { statusline } from "./statusline.js";
import { Store } from "./store.js";

const HELP = `usageglass ${VERSION}
Local, live dashboard of your AI coding agent usage (Claude Code, Codex, Gemini CLI).
Reads the session logs those tools already write; nothing leaves your machine.

Usage: usageglass [options]           Start the dashboard
       usageglass statusline [options] Print one status line and exit (for Claude Code's statusLine)

Options:
  -p, --port <n>           Port to serve on (default 8765; tries the next ones if busy)
      --interval <sec>     Seconds between log scans (default 2)
      --block-limit <usd>  Your budget per 5-hour window: drawn on the charts, used for alerts
      --weekly-limit <usd> Your budget per rolling 7 days
      --notify             Desktop notification at 80% and 95% of a limit or budget,
                           and when you're on pace to hit one before it resets
      --hide-prompts       Don't show prompt text in the dashboard (costs still shown)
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
  let values, positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      options: {
        port: { type: "string", short: "p" },
        interval: { type: "string" },
        "block-limit": { type: "string" },
        "weekly-limit": { type: "string" },
        prices: { type: "string" },
        demo: { type: "boolean" },
        notify: { type: "boolean" },
        "hide-prompts": { type: "boolean" },
        "no-open": { type: "boolean" },
        version: { type: "boolean", short: "v" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: true,
    }));
  } catch (e) {
    fail((e as Error).message);
  }
  if (values.help) return void process.stdout.write(HELP);
  if (values.version) return void console.log(VERSION);
  const command = positionals[0];
  if (positionals.length > 1 || (command !== undefined && command !== "statusline")) fail(`unknown command "${positionals.join(" ")}"`);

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

  if (command === "statusline") return runStatusline({ pricing, budgets, pricesFile, demo: !!values.demo });

  const demo = !!values.demo;
  const store = new Store({
    adapters: demo ? [] : ADAPTERS,
    pricing,
    host: { home: homedir(), env: process.env },
    budgets,
    pricesFile,
    appVersion: VERSION,
    demo,
    hidePrompts: !!values["hide-prompts"],
  });
  const notifier = values.notify
    ? new Notifier((a) => {
        console.log(`[${new Date().toLocaleTimeString()}] ${a.title}. ${a.body}`);
        desktopNotify(a);
      })
    : null;
  const checkAlerts = () => notifier?.check(store.summary(), Date.now());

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
    if (notifier) console.log("Notifications on: at 80% and 95% of a limit or budget, and when on pace to hit one.");
    checkAlerts();
    let lastCheck = Date.now();
    const timer = setInterval(() => {
      try {
        // Re-check on new data, and at least every minute (forecasts and resets move with time).
        if (store.scan() || Date.now() - lastCheck >= 60e3) {
          lastCheck = Date.now();
          checkAlerts();
        }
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

/** Only what the line needs: the last 8 days of logs (7-day window plus a 5-hour block). */
const STATUS_SPAN = 8 * 864e5;

async function runStatusline(o: { pricing: Pricing; budgets: { block: number | null; weekly: number | null }; pricesFile: string; demo: boolean }): Promise<void> {
  const now = Date.now();
  const stdin = await readStdin(250);
  let session: string | null = null;
  try {
    // Claude Code passes JSON about the current session on stdin.
    const j = JSON.parse(stdin) as { session_id?: unknown };
    if (typeof j.session_id === "string" && j.session_id) session = `claude:${j.session_id}`;
  } catch {
    /* no or non-JSON input: show totals only */
  }
  const store = new Store({
    adapters: o.demo ? [] : ADAPTERS, pricing: o.pricing, host: { home: homedir(), env: process.env },
    budgets: o.budgets, pricesFile: o.pricesFile, appVersion: VERSION, demo: o.demo, since: now - STATUS_SPAN,
  });
  if (o.demo) loadDemo(store, now);
  else store.scan();
  let sessionUsd: number | null = null;
  if (session) {
    sessionUsd = 0;
    for (const r of store.records.values()) if (r.session === session) sessionUsd += r.usd;
  }
  process.stdout.write(statusline({ summary: store.summary(now), now, sessionUsd }) + "\n");
}

/** Reads piped stdin, giving up after `ms` (and immediately if stdin is a terminal). */
function readStdin(ms: number): Promise<string> {
  if (process.stdin.isTTY) return Promise.resolve("");
  return new Promise((resolve) => {
    let data = "";
    const done = () => {
      clearTimeout(timer);
      process.stdin.pause();
      resolve(data);
    };
    const timer = setTimeout(done, ms);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", done);
    process.stdin.on("error", done);
  });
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
