import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { UsageService } from "../dist/service.js";
import { formatText } from "../dist/format.js";
import { usageDir } from "../dist/paths.js";
import { AGY_OK_SCRIPT, makeTemp, testEnv, writeJson, writeScript } from "./helpers.mjs";

const NOW = Date.parse("2026-05-01T09:27:00Z");

function dirs(t) {
  const root = makeTemp(t);
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  return { root, home, bin };
}

function serviceFor(env, home, extra = {}) {
  return new UsageService({ env, home, platform: "linux", now: () => NOW, ...extra });
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code !== "ESRCH";
  }
}

async function waitDead(pid, timeoutMs = 1500) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (!isAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !isAlive(pid);
}

function countLines(file) {
  try {
    return fs.readFileSync(file, "utf8").split("\n").filter((line) => line !== "").length;
  } catch {
    return 0;
  }
}

test("all tools unavailable when nothing is installed or stored", async (t) => {
  const { home, bin } = dirs(t);
  const env = testEnv(home, bin);
  const service = serviceFor(env, home);
  const out = await service.getUsage();
  for (const tool of ["claude", "codex", "antigravity", "opencode"]) {
    assert.equal(out.tools[tool].status, "unavailable", tool);
    assert.equal(out.tools[tool].measured_at, null, tool);
    assert.deepEqual(out.tools[tool].groups, [], tool);
    assert.ok(out.tools[tool].reason.length > 0, tool);
  }
  assert.match(out.tools.claude.reason, /not found/);
  assert.match(out.tools.antigravity.reason, /not found/);
  assert.match(out.tools.codex.reason, /not found/);
  assert.match(out.tools.opencode.reason, /does not expose/);
  const text = formatText(out);
  assert.match(text, /Claude Code: unavailable - /);
  assert.match(text, /OpenCode: unavailable - OpenCode does not expose rate limits/);
});

test("antigravity command result is read, sanitized and sorted in text", async (t) => {
  const { root, home, bin } = dirs(t);
  const counter = path.join(root, "counter.txt");
  writeScript(bin, "agy", AGY_OK_SCRIPT);
  const env = testEnv(home, bin, {
    COUNTER_FILE: counter,
    SECRET_STDERR: "private-email-value /srv/private/path",
  });
  const service = serviceFor(env, home);
  const out = await service.getUsage({ tools: ["antigravity"], max_age_seconds: 0 });
  const entry = out.tools.antigravity;
  assert.equal(entry.status, "ok");
  assert.equal(entry.source, "agy usage --json");
  assert.equal(entry.groups[0].name, "Gemini Models");
  assert.deepEqual(entry.groups[0].models, ["gemini-2.5-pro", "gemini-3-flash"]);
  assert.equal(entry.groups[0].limits[0].remaining_percent, 80);
  assert.equal(entry.groups[0].limits[1].remaining_percent, 55);
  assert.match(JSON.stringify(out), /^.*Gemini Models/);
  assert.doesNotMatch(JSON.stringify(out), /private-email-value|\/srv\/private/);
  assert.equal(countLines(counter), 1);
  const text = formatText(out);
  const lines = text.split("\n");
  assert.match(lines[0], /^Antigravity \/ Gemini Models: weekly 55\.0% left, resets in /);
  assert.match(lines[1], /^Antigravity \/ Gemini Models: 5h 80\.0% left, resets in /);
});

test("antigravity failed command falls back to agy-limits.json", async (t) => {
  const { home, bin } = dirs(t);
  writeScript(
    bin,
    "agy",
    `#!/bin/sh
echo "private-email-value /srv/private" >&2
echo "not signed in" >&2
exit 1
`,
  );
  const nowSec = Math.floor(NOW / 1000);
  const file = path.join(usageDir({ platform: "linux", env: testEnv(home, bin), home }), "agy-limits.json");
  writeJson(file, {
    families: {
      gemini: {
        five_hour: { used_percentage: 96, resets_at: nowSec + 600 },
        written_at: nowSec - 5,
      },
    },
  });
  const env = testEnv(home, bin);
  const service = serviceFor(env, home);
  const out = await service.getUsage({ tools: ["antigravity"], max_age_seconds: 0 });
  assert.equal(out.tools.antigravity.status, "ok");
  assert.equal(out.tools.antigravity.source, "agy-limits.json");
  assert.equal(out.tools.antigravity.groups[0].limits[0].remaining_percent, 4);
  assert.doesNotMatch(JSON.stringify(out), /private-email-value|\/srv\/private/);
});

test("antigravity command failures: not signed in, broken JSON, 2 MiB output", async (t) => {
  const { home, bin } = dirs(t);
  const env = testEnv(home, bin);

  writeScript(
    bin,
    "agy",
    `#!/bin/sh
echo "private-email-value /srv/private" >&2
echo "Please sign in to continue" >&2
exit 1
`,
  );
  let service = serviceFor(env, home);
  let out = await service.getUsage({ tools: ["antigravity"], max_age_seconds: 0 });
  assert.equal(out.tools.antigravity.status, "unavailable");
  assert.equal(out.tools.antigravity.reason, "Antigravity CLI is not signed in");
  assert.doesNotMatch(JSON.stringify(out), /private-email-value|\/srv\/private/);

  writeScript(bin, "agy", `#!/usr/bin/env node\nprocess.stdout.write("this is not json");\n`);
  service = serviceFor(env, home);
  out = await service.getUsage({ tools: ["antigravity"], max_age_seconds: 0 });
  assert.equal(out.tools.antigravity.status, "unavailable");
  assert.match(out.tools.antigravity.reason, /invalid JSON/);

  writeScript(bin, "agy", `#!/usr/bin/env node\nprocess.stdout.write(Buffer.alloc(2 * 1024 * 1024, 120));\n`);
  service = serviceFor(env, home);
  out = await service.getUsage({ tools: ["antigravity"], max_age_seconds: 0 });
  assert.equal(out.tools.antigravity.status, "unavailable");
  assert.match(out.tools.antigravity.reason, /too large/);
});

test("antigravity hanging command times out and kills its child process tree", async (t) => {
  const { root, home, bin } = dirs(t);
  const pidFile = path.join(root, "child.pid");
  writeScript(
    bin,
    "agy",
    `#!/usr/bin/env node
const { spawn } = require("child_process");
const fs = require("fs");
const child = spawn("sleep", ["30"], { stdio: "inherit" });
fs.writeFileSync(process.env.PIDFILE, String(child.pid));
setInterval(() => {}, 1000);
`,
  );
  const env = testEnv(home, bin, { PIDFILE: pidFile });
  const service = serviceFor(env, home, { timeoutMs: 250 });
  const started = Date.now();
  const out = await service.getUsage({ tools: ["antigravity"], max_age_seconds: 0 });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 2000, `took ${elapsed} ms`);
  assert.equal(out.tools.antigravity.status, "unavailable");
  assert.match(out.tools.antigravity.reason, /timed out/);
  const pid = Number(fs.readFileSync(pidFile, "utf8"));
  assert.ok(pid > 0);
  assert.equal(await waitDead(pid), true, "descendant process should be killed");
});

test("normal exit kills descendants that still hold stdout open", async (t) => {
  const { root, home, bin } = dirs(t);
  const pidFile = path.join(root, "child.pid");
  writeScript(
    bin,
    "agy",
    `#!/usr/bin/env node
const { spawn } = require("child_process");
const fs = require("fs");
const child = spawn("sleep", ["30"], { stdio: "inherit" });
fs.writeFileSync(process.env.PIDFILE, String(child.pid));
const payload = {
  status: "success",
  command: { data: { groups: [{ name: "Gemini Models", buckets: [
    { window: "5h", remaining_fraction: 0.5, reset_time: new Date(Date.now() + 3600 * 1000).toISOString() }
  ] }] } }
};
process.stdout.write(JSON.stringify(payload));
process.exit(0);
`,
  );
  const env = testEnv(home, bin, { PIDFILE: pidFile });
  const service = serviceFor(env, home, { timeoutMs: 3000 });
  const started = Date.now();
  const out = await service.getUsage({ tools: ["antigravity"], max_age_seconds: 0 });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 2000, `took ${elapsed} ms`);
  assert.equal(out.tools.antigravity.status, "ok");
  assert.equal(out.tools.antigravity.groups[0].limits[0].remaining_percent, 50);
  const pid = Number(fs.readFileSync(pidFile, "utf8"));
  assert.ok(pid > 0);
  assert.equal(await waitDead(pid), true, "background descendant should be killed on exit");
});

test("claude file read through service, with override and bad files", async (t) => {
  const { root, home, bin } = dirs(t);
  const nowSec = Math.floor(NOW / 1000);
  const file = path.join(home, ".local", "share", "dev.yerminal.workspace", "agent-usage", "claude-limits.json");
  writeJson(file, {
    five_hour: { used_percentage: 92.0, resets_at: nowSec + 600 },
    seven_day: { used_percentage: 50, resets_at: nowSec + 2 * 86400 },
    written_at: nowSec - 10,
  });
  const env = testEnv(home, bin);
  let service = serviceFor(env, home);
  let out = await service.getUsage({ tools: ["claude"], max_age_seconds: 0 });
  assert.equal(out.tools.claude.status, "ok");
  assert.equal(out.tools.claude.source, "claude-limits.json");
  assert.equal(out.tools.claude.groups[0].limits[0].remaining_percent, 8);
  assert.equal(out.tools.claude.groups[0].limits[1].window, "weekly");
  assert.equal(formatText(out).split("\n")[0], "Claude Code / Claude: 5h 8.0% left, resets in 10m");
  assert.equal(formatText(out).split("\n")[1], "Claude Code / Claude: weekly 50.0% left, resets in 2d");

  const custom = path.join(root, "custom-usage");
  writeJson(path.join(custom, "claude-limits.json"), {
    five_hour: { used_percentage: 25, resets_at: nowSec + 600 },
    written_at: nowSec,
  });
  const overrideEnv = testEnv(home, bin, { YERMINAL_USAGE_DIR: custom });
  service = serviceFor(overrideEnv, home);
  out = await service.getUsage({ tools: ["claude"], max_age_seconds: 0 });
  assert.equal(out.tools.claude.status, "ok");
  assert.equal(out.tools.claude.groups[0].limits[0].remaining_percent, 75);

  fs.writeFileSync(file, '{"five_hour":{"used_percentage":');
  service = serviceFor(env, home);
  out = await service.getUsage({ tools: ["claude"], max_age_seconds: 0 });
  assert.equal(out.tools.claude.status, "unavailable");
  assert.match(out.tools.claude.reason, /could not be read/);

  writeJson(file, {
    five_hour: { used_percentage: 10, resets_at: nowSec - 5 },
    written_at: nowSec - 100,
  });
  service = serviceFor(env, home);
  out = await service.getUsage({ tools: ["claude"], max_age_seconds: 0 });
  assert.equal(out.tools.claude.status, "stale");
  assert.equal(out.tools.claude.reason, "reset since the last measurement");
  assert.deepEqual(out.tools.claude.groups, []);
  assert.match(formatText(out), /Claude Code: stale - reset since the last measurement/);
});

const CODEX_RPC_SCRIPT = `#!/usr/bin/env node
const mode = process.env.CODEX_MODE || "ok";
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.id === 1) {
      if (mode === "hang") continue;
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "note", params: {} }) + "\\n");
      process.stdout.write("not json noise\\n");
      process.stdout.write(JSON.stringify({ id: 1, result: {} }) + "\\n");
    } else if (msg.method === "initialized") {
      // expected notification
    } else if (msg.id === 2) {
      if (mode === "hang") continue;
      if (mode === "rpc_error") {
        process.stdout.write(JSON.stringify({ id: 2, error: { code: -32601, message: "method not found" } }) + "\\n");
        continue;
      }
      const snapshot = mode === "one_window"
        ? { primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 2000000000 } }
        : {
            primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 2000000000 },
            secondary: { usedPercent: 60, windowDurationMins: 10080, resetsAt: 2005000000 }
          };
      const result = {
        email: "private-email-value",
        accountId: "acct-xyz",
        rateLimitsByLimitId: { codex: snapshot, other: { primary: { usedPercent: 99 } } }
      };
      process.stdout.write(JSON.stringify({ id: 2, result }) + "\\n");
    }
  }
});
setInterval(() => {}, 1000);
`;

test("codex app-server RPC returns limits, one window, errors and timeout", async (t) => {
  const { home, bin } = dirs(t);
  writeScript(bin, "codex", CODEX_RPC_SCRIPT);
  const env = testEnv(home, bin);
  let service = serviceFor(env, home);
  let out = await service.getUsage({ tools: ["codex"], max_age_seconds: 0 });
  assert.equal(out.tools.codex.status, "ok");
  assert.equal(out.tools.codex.source, "codex app-server");
  assert.equal(out.tools.codex.measured_at, new Date(NOW).toISOString());
  assert.equal(out.tools.codex.groups[0].name, "Codex CLI");
  assert.equal(out.tools.codex.groups[0].limits[0].remaining_percent, 75);
  assert.equal(out.tools.codex.groups[0].limits[1].remaining_percent, 40);
  assert.doesNotMatch(JSON.stringify(out), /private-email-value|acct-xyz/);

  const oneEnv = testEnv(home, bin, { CODEX_MODE: "one_window" });
  service = serviceFor(oneEnv, home);
  out = await service.getUsage({ tools: ["codex"], max_age_seconds: 0 });
  assert.equal(out.tools.codex.status, "ok");
  assert.equal(out.tools.codex.groups[0].limits.length, 1);
  assert.equal(out.tools.codex.groups[0].limits[0].window, "5h");

  const errorEnv = testEnv(home, bin, { CODEX_MODE: "rpc_error" });
  service = serviceFor(errorEnv, home);
  out = await service.getUsage({ tools: ["codex"], max_age_seconds: 0 });
  assert.equal(out.tools.codex.status, "unavailable");
  assert.equal(out.tools.codex.reason, "Codex CLI is too old");

  const hangEnv = testEnv(home, bin, { CODEX_MODE: "hang" });
  service = serviceFor(hangEnv, home, { timeoutMs: 200 });
  const started = Date.now();
  out = await service.getUsage({ tools: ["codex"], max_age_seconds: 0 });
  assert.ok(Date.now() - started < 2000);
  assert.equal(out.tools.codex.status, "unavailable");
  assert.match(out.tools.codex.reason, /timed out/);
});

test("codex fallback reads newest rollout log and prefers default limit bucket", async (t) => {
  const { home, bin } = dirs(t);
  const rolloutDir = path.join(home, ".codex", "sessions", "2026", "05", "01");
  fs.mkdirSync(rolloutDir, { recursive: true });
  const defaultLine = JSON.stringify({
    timestamp: "2026-05-01T08:00:00Z",
    payload: {
      type: "token_count",
      info: { total_token_usage: { input_tokens: 5 } },
      rate_limits: {
        limit_id: "codex",
        primary: { used_percent: 40, window_minutes: 300, resets_at: 2000000000 },
        secondary: { used_percent: 70, window_minutes: 10080, resets_at: 2005000000 },
      },
    },
  });
  const otherLine = JSON.stringify({
    timestamp: "2026-05-01T08:30:00Z",
    payload: {
      type: "token_count",
      rate_limits: {
        limit_id: "other-model",
        primary: { used_percent: 99, window_minutes: 300, resets_at: 2000000000 },
      },
    },
  });
  fs.writeFileSync(
    path.join(rolloutDir, "rollout-2026-05-01T08-00-00-abc.jsonl"),
    [JSON.stringify({ payload: { type: "message" } }), defaultLine, otherLine].join("\n") + "\n",
  );
  const env = testEnv(home, bin);
  const service = serviceFor(env, home);
  const out = await service.getUsage({ tools: ["codex"], max_age_seconds: 0 });
  assert.equal(out.tools.codex.status, "ok");
  assert.equal(out.tools.codex.source, "codex rollout log");
  assert.equal(out.tools.codex.measured_at, "2026-05-01T08:00:00.000Z");
  assert.equal(out.tools.codex.groups[0].limits[0].remaining_percent, 60);
  assert.equal(out.tools.codex.groups[0].limits[1].remaining_percent, 30);

  fs.rmSync(path.join(home, ".codex"), { recursive: true, force: true });
  const empty = serviceFor(env, home);
  const none = await empty.getUsage({ tools: ["codex"], max_age_seconds: 0 });
  assert.equal(none.tools.codex.status, "unavailable");
});

test("parallel calls share one read; cache expires and stale is recomputed", async (t) => {
  const { root, home, bin } = dirs(t);
  const counter = path.join(root, "counter.txt");
  writeScript(bin, "agy", AGY_OK_SCRIPT);
  const env = testEnv(home, bin, { COUNTER_FILE: counter });
  let current = NOW;
  const service = new UsageService({ env, home, platform: "linux", now: () => current });

  const [a, b] = await Promise.all([
    service.getUsage({ tools: ["antigravity"], max_age_seconds: 0 }),
    service.getUsage({ tools: ["antigravity"], max_age_seconds: 0 }),
  ]);
  assert.equal(a.tools.antigravity.status, "ok");
  assert.equal(b.tools.antigravity.status, "ok");
  assert.equal(countLines(counter), 1);

  await service.getUsage({ tools: ["antigravity"] });
  assert.equal(countLines(counter), 1);
  current += 30_000;
  await service.getUsage({ tools: ["antigravity"] });
  assert.equal(countLines(counter), 1);
  current += 31_000;
  await service.getUsage({ tools: ["antigravity"] });
  assert.equal(countLines(counter), 2);
  await service.getUsage({ tools: ["antigravity"], max_age_seconds: 0 });
  assert.equal(countLines(counter), 3);

  const nowSec = Math.floor(NOW / 1000);
  const claudeFile = path.join(home, ".local", "share", "dev.yerminal.workspace", "agent-usage", "claude-limits.json");
  writeJson(claudeFile, {
    five_hour: { used_percentage: 50, resets_at: nowSec + 30 },
    written_at: nowSec,
  });
  let claudeNow = NOW;
  const claudeService = new UsageService({
    env: testEnv(home, bin),
    home,
    platform: "linux",
    now: () => claudeNow,
  });
  const first = await claudeService.getUsage({ tools: ["claude"], max_age_seconds: 60 });
  assert.equal(first.tools.claude.status, "ok");
  assert.equal(first.tools.claude.groups[0].limits[0].remaining_percent, 50);
  claudeNow += 40_000;
  const second = await claudeService.getUsage({ tools: ["claude"], max_age_seconds: 60 });
  assert.equal(second.tools.claude.status, "stale");
  assert.equal(second.tools.claude.reason, "reset since the last measurement");
  assert.deepEqual(second.tools.claude.groups, []);
});

test("one failing or slow tool does not hide the others", async (t) => {
  const { root, home, bin } = dirs(t);
  const nowSec = Math.floor(NOW / 1000);
  const claudeFile = path.join(home, ".local", "share", "dev.yerminal.workspace", "agent-usage", "claude-limits.json");
  writeJson(claudeFile, {
    five_hour: { used_percentage: 10, resets_at: nowSec + 600 },
    written_at: nowSec,
  });
  writeScript(
    bin,
    "agy",
    `#!/usr/bin/env node
setInterval(() => {}, 1000);
`,
  );
  const env = testEnv(home, bin);
  const service = serviceFor(env, home, { timeoutMs: 200 });
  const started = Date.now();
  const out = await service.getUsage({ tools: ["claude", "antigravity", "opencode"], max_age_seconds: 0 });
  assert.ok(Date.now() - started < 2000);
  assert.equal(out.tools.claude.status, "ok");
  assert.equal(out.tools.antigravity.status, "unavailable");
  assert.match(out.tools.antigravity.reason, /timed out/);
  assert.equal(out.tools.opencode.status, "unavailable");
  assert.equal(Object.keys(out.tools).includes("codex"), false);
});
