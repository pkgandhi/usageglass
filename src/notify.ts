import { spawn } from "node:child_process";
import { fmtDur, fmtUSD, isActive, usedFraction, type LimitRow, type Summary } from "./summary.js";

export interface Alert {
  /** Identifies the window period and the reason, so each alert fires once per window. */
  key: string;
  title: string;
  body: string;
}

/** Fractions of a limit (or of your budget) that trigger an alert. */
export const THRESHOLDS = [0.8, 0.95];

const amount = (r: LimitRow): string => (r.kind === "reported" ? `${Math.round(r.value)}%` : fmtUSD(r.value));
const capText = (r: LimitRow): string => (r.capKind === "budget" ? ` of your ${fmtUSD(r.cap!)} budget` : "");
const resetText = (r: LimitRow, now: number): string => (r.resetsAt ? ` It resets in ${fmtDur(r.resetsAt - now)}.` : "");

/** What is worth telling the user right now, given the current summary. */
export function alertsFor(summary: Summary, now: number): Alert[] {
  const out: Alert[] = [];
  for (const r of summary.limits) {
    if (!isActive(r, now)) continue;
    const period = `${r.tool}|${r.label}|${r.resetsAt ?? r.start ?? ""}`;
    const name = `${r.toolLabel} ${r.label}`;
    const frac = usedFraction(r);
    const crossed = frac === null ? undefined : [...THRESHOLDS].reverse().find((t) => frac >= t);
    if (crossed !== undefined) {
      out.push({
        key: `${period}|${crossed}`,
        title: `${name}: ${Math.round(frac! * 100)}% used`,
        body: `${amount(r)}${capText(r)} used.${resetText(r, now)}`,
      });
    }
    if (r.hitAt && r.hitAt > now && crossed === undefined) {
      out.push({
        key: `${period}|forecast`,
        title: `${name}: on pace to run out`,
        body: `At the current pace you'll reach the limit in about ${fmtDur(r.hitAt - now)}, before it resets.${resetText(r, now)}`,
      });
    }
  }
  return out;
}

/** Sends each alert once (per window period and threshold) for the lifetime of the process. */
export class Notifier {
  private sent = new Set<string>();
  constructor(private send: (a: Alert) => void) {}

  check(summary: Summary, now: number): Alert[] {
    const fresh = alertsFor(summary, now).filter((a) => !this.sent.has(a.key));
    for (const a of fresh) {
      this.sent.add(a.key);
      // A higher threshold implies the forecast is moot for this window.
      this.sent.add(a.key.replace(/\|[^|]+$/, "|forecast"));
      this.send(a);
    }
    return fresh;
  }
}

/**
 * Shows a desktop notification. Text is passed as arguments or environment variables, never
 * spliced into a script. Failures are ignored: the alert is also printed to the terminal.
 */
export function desktopNotify(a: Alert, platform = process.platform): void {
  let cmd: string;
  let args: string[];
  let env: NodeJS.ProcessEnv | undefined;
  if (platform === "darwin") {
    cmd = "osascript";
    args = ["-e", "on run argv", "-e", "display notification (item 2 of argv) with title (item 1 of argv)", "-e", "end run", a.title, a.body];
  } else if (platform === "win32") {
    cmd = "powershell.exe";
    args = ["-NoProfile", "-NonInteractive", "-Command",
      "Add-Type -AssemblyName System.Windows.Forms; $n = New-Object System.Windows.Forms.NotifyIcon; " +
      "$n.Icon = [System.Drawing.SystemIcons]::Information; $n.Visible = $true; " +
      "$n.ShowBalloonTip(10000, $env:USAGEGLASS_TITLE, $env:USAGEGLASS_BODY, 'Info'); Start-Sleep -Seconds 11; $n.Dispose()"];
    env = { ...process.env, USAGEGLASS_TITLE: a.title, USAGEGLASS_BODY: a.body };
  } else {
    cmd = "notify-send";
    args = ["--app-name=usageglass", a.title, a.body];
  }
  try {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true, windowsHide: true, env });
    child.on("error", () => {});
    child.unref();
  } catch {
    /* no notifier available */
  }
}
