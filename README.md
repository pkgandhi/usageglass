<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/logo-dark.svg">
    <img alt="usageglass" src="docs/logo-light.svg" height="56">
  </picture>
</h1>

A local, live dashboard of your AI coding agent usage: **tokens, spend, limits, rhythm and models** across **Claude Code, Codex and Gemini CLI**.

It reads the session logs those tools already write on your machine. Nothing is uploaded, there is no account, and it updates every couple of seconds while you work.

![usageglass dashboard (demo data)](docs/screenshot.png)

## Quick start

```sh
npx usageglass
```

That indexes your logs and opens the dashboard at `http://127.0.0.1:8765`. Requires Node.js 22 or newer.

No Node? Download a standalone binary for macOS, Linux or Windows from the [latest release](../../releases/latest), then run it:

```sh
./usageglass            # macOS / Linux
usageglass.exe          # Windows
```

Want to look around first? `npx usageglass --demo` shows synthetic data instead of your logs.

## What you see

| Panel | What it tells you |
|---|---|
| **Spend / tokens** | Estimated cost at API list prices, output tokens (with the reasoning share), total prompt tokens and how much came from cache |
| **Limits** | Codex's own reported 5-hour and weekly usage with reset times; for Claude Code, your current 5-hour window measured against your budget or your busiest past window |
| **Over time** | Spend or tokens per day (per hour in the 24h view), stacked by model |
| **Models** | Each model's share, which tool used it, requests, tokens in and out |
| **Rhythm** | When you work: requests by weekday and hour |
| **Token mix** | Uncached input, cache writes, cache reads and output, with what each costs |
| **5-hour windows** | Usage per window, with an optional budget line |
| **Projects, recent requests** | Where the usage went, and the latest calls |

Filter by harness and time range, and switch between **Spend** and **Tokens**. The choice is remembered, and can be set in the URL: `?harness=codex&metric=tok&range=30d`.

## Where it reads from

| Harness | Logs | Override with |
|---|---|---|
| Claude Code | `~/.claude/projects/**/*.jsonl` | `CLAUDE_CONFIG_DIR` |
| Codex CLI | `~/.codex/sessions/**/*.jsonl`, `~/.codex/archived_sessions/` | `CODEX_HOME` |
| Gemini CLI | `~/.gemini/tmp/*/chats/*.json` | `GEMINI_DIR` |

Gemini CLI support follows its chat file format but has seen less real-world testing than the other two. If its numbers look off, please [open an issue](../../issues).

Claude.ai, ChatGPT and Gemini web or desktop chats are not stored on your machine, so they can't be included.

## About the numbers

- **Spend is an estimate** at API list prices. On a subscription plan (Claude Pro/Max, ChatGPT Plus/Pro, etc.) you are not billed per token, so treat it as a way to compare usage, not a bill.
- **Each model response is counted once.** Claude Code writes a streamed message once per content block, and Codex repeats usage events; both are de-duplicated.
- **Input** is split into uncached input, cache writes and cache reads, because they are priced very differently. **Output** includes reasoning/thinking tokens, which are billed as output.
- **Limits:** Codex logs the percentage of your plan's windows it has used, and usageglass shows those figures as-is. Claude Code doesn't log its plan limits; use `/usage` in Claude Code for the real figure, or pass `--block-limit` to compare against your own budget.

### Prices

Anthropic models are priced out of the box. Other models show as "no price" and count as $0 in spend (they still appear fully in the Tokens view) until you add them to a prices file:

```jsonc
// ~/.config/usageglass/prices.json   (Windows: %APPDATA%\usageglass\prices.json)
// USD per 1M tokens, matched by longest model-id prefix
{
  "example-model":      { "input": 1.25, "output": 10, "cache_read": 0.125 },
  "example-model-mini": { "input": 0.25, "output": 2 }
}
```

Keys are model-id prefixes as they appear on the dashboard (e.g. a key `gpt-6` covers `gpt-6.1-sol`). The numbers above are placeholders; use your provider's current price list. `cache_read` and `cache_write` default to the input price when omitted. Restart usageglass after editing, or point to a file with `--prices <file>`.

## Options

```
usageglass [options]

  -p, --port <n>           Port to serve on (default 8765; tries the next ones if busy)
      --interval <sec>     Seconds between log scans (default 2)
      --block-limit <usd>  Your budget per 5-hour window, drawn on the charts
      --weekly-limit <usd> Your budget per rolling 7 days
      --prices <file>      Extra model prices
      --demo               Show synthetic demo data instead of your logs
      --no-open            Don't open a browser tab
  -v, --version            Print the version
  -h, --help               Show this help
```

## Privacy and security

- Runs entirely on your machine and makes no network requests.
- The server listens on `127.0.0.1` only and rejects requests whose `Host` header isn't a loopback address, so a web page can't read your usage through DNS rebinding.
- It reads log files and never writes to them.

## Development

```sh
git clone <this repo> && cd usageglass
npm install
npm test          # builds, then runs the test suite
npm run demo      # dashboard with synthetic data
npm start         # dashboard with your own logs
```

The code is small and has no runtime dependencies:

| File | Role |
|---|---|
| `src/adapters/*.ts` | One file per harness: turns its log lines into normalized usage events |
| `src/store.ts` | Incremental file reading, de-duplication, the JSON payload |
| `src/pricing.ts` | Price table and cost calculation |
| `src/server.ts`, `src/cli.ts` | Local HTTP server and command line |
| `public/dashboard.html` | The whole UI: plain HTML, CSS and JavaScript, embedded into the build |

### Adding a harness

Write an `Adapter` (see `src/types.ts`) that reads that harness's logs and calls `sink.emit(...)` once per model response, with a key that is stable across re-reads. Register it in `src/adapters/index.ts`, and add a test with a small fixture in `test/`. Use `test/codex.test.ts` as a model.

### Releasing

Bump `version` in `package.json`, commit, then tag and push:

```sh
git tag v0.1.0 && git push origin v0.1.0
```

The release workflow runs the tests, publishes to npm (this needs an `NPM_TOKEN` repository secret), builds standalone binaries with Bun, and attaches them to a GitHub release.

## License

[MIT](LICENSE)
