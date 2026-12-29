# @yerminal/usage-mcp

An [MCP](https://modelcontextprotocol.io) server (name `yerminal-usage`) that lets an AI assistant
read how much rate limit is left in the local AI command line tools on the same machine. Call it
before opening sub-agents or starting long work, so the next task can go to a tool that still has
limit left instead of hitting a limit midway.

It is read-only and local. It never reads credential, token, cookie or keyring files, never starts a
model turn, and never makes a network call of its own.

## Requirements

- Node.js 20 or newer (`npx` is used to run the server).
- Optional, one or more of the tools it reads:
  - Antigravity CLI (`agy`) for `agy usage --json`, or Yerminal's `agy-limits.json`.
  - Claude Code with Yerminal's agent-usage status line switched on, which writes
    `claude-limits.json`.
  - Codex CLI (`codex`) for `codex app-server`, or recent Codex rollout logs.
  - OpenCode is reported as unavailable because it exposes no limit reading.

## Where each number comes from

| Tool | Source | Notes |
| --- | --- | --- |
| Antigravity | `agy usage --json` run with closed stdin | Group model names come from the group's `models` field or its `description` sentence (`Models within this group: ...`). If the command is missing, fails or returns no limits, the server falls back to Yerminal's `agy-limits.json`. |
| Claude Code | Yerminal's `claude-limits.json` | Claude Code has no limit command. Yerminal writes this file while its Agent usage status line is switched on. |
| Codex | `codex app-server` over stdio JSON-RPC (`initialize`, `initialized`, `account/rateLimits/read`) | If that is missing, fails or returns no limits, the server reads the newest `rollout-*.jsonl` under the Codex home's `sessions` and `archived_sessions` folders. |
| OpenCode | None | Always `unavailable` with the reason that OpenCode does not expose rate limits. |

Yerminal's folder is `<data dir>/dev.yerminal.workspace/agent-usage`, where the data dir is:

- Linux: `$XDG_DATA_HOME` or `~/.local/share`
- macOS: `~/Library/Application Support`
- Windows: `%APPDATA%`

Set `YERMINAL_USAGE_DIR` to override the whole folder.

## Install

Claude Code (user scope, so the tool is available in every folder):

```sh
claude mcp add -s user yerminal-usage -- npx -y @yerminal/usage-mcp
```

Codex:

```sh
codex mcp add yerminal-usage -- npx -y @yerminal/usage-mcp
```

Any other MCP client: run `npx -y @yerminal/usage-mcp` as a stdio server.

The package is not on npm yet. Until it is, clone this repository, run `npm ci && npm run build` in it
and use `node /path/to/usage-mcp/dist/index.js` in place of `npx -y @yerminal/usage-mcp`.

## Tool

### `get_usage`

Reads the remaining rate limits for the requested tools. The tool is marked read-only.

| Argument | Type | Meaning |
| --- | --- | --- |
| `tools` | array of `"claude"`, `"codex"`, `"antigravity"`, `"opencode"`, optional | Tools to read. Omit to read all four at the same time. |
| `max_age_seconds` | number, optional | Maximum age of a cached reading in seconds. Default 60; `0` reads now. |

All requested tools are read at the same time, so one slow or failing tool never hides the others.
Results are kept in memory for 60 seconds; parallel calls share one read.

Each tool in the structured result has:

- `status`: `"ok"`, `"stale"` or `"unavailable"`
- `reason`: why it is not `ok`
- `source`: which local source produced the reading
- `measured_at`: ISO time of the reading, or `null`
- `age_seconds`: seconds since `measured_at`, or `null`
- `groups[]`: `name`, `models` when known, `limits[]` with `window` (`"5h"` or `"weekly"`),
  `remaining_percent` (one decimal), `resets_at` (ISO) and `resets_in_seconds`, plus
  `expired_windows[]` when some windows in the group have already reset

A window whose reset time has passed is not shown with its old percentage. If a group still has
a live window, the expired one is listed in `expired_windows` and in the text; if no live window
remains, the tool is `stale` with the reason `reset since the last measurement`.

The text result has one line per limit, lowest remaining first:

```text
Antigravity / Gemini Models: 5h 4.2% left, resets in 2h 33m
Claude Code / Claude: 5h 8.0% left, resets in 1h 20m, measured 3h 5m ago
Claude Code / Claude: 5h reset since the last measurement
```

The `, measured ... ago` suffix appears when the reading is older than 10 minutes. Unavailable
and stale tools get one short status line each. A missing reset time is shown as
`reset time unknown`.

## Security

- This server itself opens no network connection and no network port. For Antigravity and Codex,
  the installed `agy` and `codex` CLIs ask their own service for the numbers using their own
  sign-in; the server only runs their read-only quota mode (never a prompt or model turn), and the
  status log files are only read.
- Group and model names from outside sources are shown only when they match a strict short-name
  form (1-60 characters of letters, digits, spaces and `. - _ ( ) + &`, no word over 24 characters
  and no 20+ character word mixing letters and digits); failing group names become `Group 1`,
  `Group 2` and failing model names are left out.
- No files, settings or MCP client configuration are written or changed.
- Account ids, e-mail addresses, conversation ids, user paths and raw command output are never
  returned or logged. Only group names, model names when reported, windows, percentages and reset
  times leave the server.
- Every child command has a 15 second limit, its whole process tree is killed, and its output is
  capped at 1 MiB.

## Limits

- Claude Code needs Yerminal's Agent usage status line setting switched on so Yerminal writes
  `claude-limits.json`. Without it Claude Code is reported as unavailable.
- The Antigravity file fallback and the Codex rollout-log fallback depend on Yerminal or Codex having
  recorded a recent reading; they are not live reads.
- OpenCode exposes no limits, so it is always unavailable.
- A source that reports no reset time shows `reset time unknown`; readings with no reset time expire
  after their window length (5 hours or 7 days).

## Development

```sh
npm install
npm test      # builds with tsc, then runs node:test against fake executables in a temporary PATH
```

## License

MIT, see [LICENSE](LICENSE).
