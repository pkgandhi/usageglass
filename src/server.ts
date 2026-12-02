import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Store } from "./store.js";

const SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Resource-Policy": "same-origin",
};

/**
 * Serves the dashboard and its data on 127.0.0.1 only. Requests must carry a loopback Host
 * header, so a web page cannot read your usage through DNS rebinding.
 */
export function createDashboardServer(store: Store, dashboardHtml: string): Server {
  const html = Buffer.from(dashboardHtml, "utf8");
  const server = createServer((req, res) => {
    const send = (code: number, body: string | Buffer, type: string) => {
      res.writeHead(code, { ...SECURITY_HEADERS, "Content-Type": type, "Content-Length": Buffer.byteLength(body) });
      res.end(req.method === "HEAD" ? undefined : body);
    };
    if (req.method !== "GET" && req.method !== "HEAD") return send(405, "method not allowed", "text/plain");
    const port = (server.address() as AddressInfo | null)?.port;
    if (!isLoopbackHost(req.headers.host, port)) return send(403, "forbidden", "text/plain");

    const path = (req.url ?? "/").split("?")[0];
    if (path === "/" || path === "/index.html") return send(200, html, "text/html; charset=utf-8");
    if (path === "/api/version") return send(200, JSON.stringify({ v: store.version }), "application/json");
    if (path === "/api/data") return send(200, store.json, "application/json");
    // Time-dependent (today, countdowns, forecasts), so computed per request rather than cached.
    if (path === "/api/summary") return send(200, JSON.stringify(store.summary()), "application/json");
    return send(404, "not found", "text/plain");
  });
  return server;
}

export function isLoopbackHost(host: string | undefined, port: number | undefined): boolean {
  if (!host) return false;
  const allowed = ["127.0.0.1", "localhost", "[::1]"];
  return allowed.some((h) => host === h || (port !== undefined && host === `${h}:${port}`));
}
