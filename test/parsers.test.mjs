import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  parseAgyUsage,
  parseAgyLimitsFile,
} from "../dist/antigravity.js";
import { parseClaudeLimits } from "../dist/claude.js";
import { parseCodexRpcResult, parseCodexRolloutLine } from "../dist/codex.js";
import { formatDuration, formatText } from "../dist/format.js";
import { materialize, STALE_REASON } from "../dist/types.js";
import {
  candidateNames,
  codexHome,
  commandSpec,
  findInDirs,
  usageDir,
} from "../dist/paths.js";
import { VERSION } from "../dist/version.js";

const NOW = Date.parse("2026-05-01T09:27:00Z");

function toolOf(reading, nowMs = NOW) {
  return materialize(reading, nowMs);
}

test("version constant matches package.json", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(VERSION, pkg.version);
  assert.equal(pkg.name, "@yerminal/usage-mcp");
});

test("antigravity usage output gives sample text, models and exact reset", () => {
  const payload = {
    status: "success",
    command: {
      data: {
        groups: [
          {
            name: "Gemini Models",
            models: ["gemini-2.5-pro"],
            buckets: [
              {
                id: "5h",
                window: "5h",
                remaining_fraction: 0.042,
                reset_time: "2026-05-01T12:00:00Z",
              },
              {
                id: "weekly",
                window: "weekly",
                remaining_fraction: 0.5,
                reset_time: "2026-05-08T12:00:00Z",
              },
            ],
          },
        ],
      },
    },
  };
  const reading = parseAgyUsage(JSON.stringify(payload), NOW);
  assert.equal(reading.status, "ok");
  const output = materialize(reading, NOW);
  assert.equal(output.status, "ok");
  assert.equal(output.source, "agy usage --json");
  assert.equal(output.measured_at, new Date(NOW).toISOString());
  assert.deepEqual(output.groups[0].models, ["gemini-2.5-pro"]);
  const five = output.groups[0].limits[0];
  assert.equal(five.window, "5h");
  assert.equal(five.remaining_percent, 4.2);
  assert.equal(five.resets_at, "2026-05-01T12:00:00.000Z");
  assert.equal(five.resets_in_seconds, 2 * 3600 + 33 * 60);

  const text = formatText({ generated_at: new Date(NOW).toISOString(), tools: { antigravity: output } });
  assert.equal(text.split("\n")[0], "Antigravity / Gemini Models: 5h 4.2% left, resets in 2h 33m");
});

test("two antigravity groups are both kept and text sorts lowest first", () => {
  const payload = {
    command: {
      data: {
        groups: [
          {
            name: "Claude Models",
            buckets: [{ window: "5h", remaining_fraction: 0.8, reset_time: "2026-05-01T12:00:00Z" }],
          },
          {
            name: "Gemini Models",
            buckets: [
              { window: "weekly", remaining_fraction: 0.1 },
              { window: "5h", remaining_fraction: 0.4 },
            ],
          },
        ],
      },
    },
  };
  const output = toolOf(parseAgyUsage(JSON.stringify(payload), NOW));
  assert.equal(output.status, "ok");
  assert.deepEqual(
    output.groups.map((g) => g.name),
    ["Claude Models", "Gemini Models"],
  );
  const text = formatText({ generated_at: "", tools: { antigravity: output } });
  const lines = text.split("\n");
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^Antigravity \/ Gemini Models: weekly 10\.0% left/);
  assert.match(lines[1], /^Antigravity \/ Gemini Models: 5h 40\.0% left/);
  assert.match(lines[2], /^Antigravity \/ Claude Models: 5h 80\.0% left/);
});

test("unknown extra window is ignored and missing reset_time is allowed", () => {
  const payload = {
    command: {
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { window: "24h", remaining_fraction: 0.1, reset_time: "2026-05-02T00:00:00Z" },
              { window: "5h", remaining_fraction: 0.25 },
            ],
          },
        ],
      },
    },
  };
  const output = toolOf(parseAgyUsage(JSON.stringify(payload), NOW));
  assert.equal(output.status, "ok");
  assert.equal(output.groups[0].limits.length, 1);
  const limit = output.groups[0].limits[0];
  assert.equal(limit.window, "5h");
  assert.equal(limit.resets_at, undefined);
  assert.equal(limit.resets_in_seconds, undefined);
  const text = formatText({ generated_at: "", tools: { antigravity: output } });
  assert.equal(text, "Antigravity / Gemini Models: 5h 25.0% left, reset time unknown");

  const onlyUnknown = parseAgyUsage(
    JSON.stringify({
      command: { data: { groups: [{ name: "G", buckets: [{ window: "12h", remaining_fraction: 0.5 }] }] } },
    }),
    NOW,
  );
  assert.equal(onlyUnknown.status, "unavailable");
});

test("fractions 0 and 1 become 0.0% and 100.0%", () => {
  const payload = {
    command: {
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { window: "5h", remaining_fraction: 0, reset_time: "2026-05-01T12:00:00Z" },
              { window: "weekly", remaining_fraction: 1, reset_time: "2026-05-08T12:00:00Z" },
            ],
          },
        ],
      },
    },
  };
  const output = toolOf(parseAgyUsage(JSON.stringify(payload), NOW));
  const limits = output.groups[0].limits;
  assert.equal(limits.find((l) => l.window === "5h").remaining_percent, 0);
  assert.equal(limits.find((l) => l.window === "weekly").remaining_percent, 100);
  const text = formatText({ generated_at: "", tools: { antigravity: output } });
  assert.match(text, /5h 0\.0% left/);
  assert.match(text, /weekly 100\.0% left/);
});

test("reset in 30 s and in 2 days formats cleanly", () => {
  assert.equal(formatDuration(30), "30s");
  assert.equal(formatDuration(2 * 86400), "2d");
  assert.equal(formatDuration(2 * 3600 + 33 * 60 + 40), "2h 33m");
  const payload = {
    command: {
      data: {
        groups: [
          {
            name: "G",
            buckets: [
              { window: "5h", remaining_fraction: 0.5, reset_in_seconds: 30 },
              { window: "weekly", remaining_fraction: 0.5, reset_in_seconds: 2 * 86400 },
            ],
          },
        ],
      },
    },
  };
  const output = toolOf(parseAgyUsage(JSON.stringify(payload), NOW), NOW);
  const five = output.groups[0].limits.find((l) => l.window === "5h");
  const week = output.groups[0].limits.find((l) => l.window === "weekly");
  assert.equal(five.resets_in_seconds, 30);
  assert.equal(week.resets_in_seconds, 172800);
  const text = formatText({ generated_at: "", tools: { antigravity: output } });
  assert.match(text, /5h 50\.0% left, resets in 30s/);
  assert.match(text, /weekly 50\.0% left, resets in 2d/);
});

test("antigravity limits file supports families and legacy formats", () => {
  const nowSec = Math.floor(NOW / 1000);
  const families = {
    families: {
      gemini: {
        five_hour: { used_percentage: 96, resets_at: nowSec + 600 },
        seven_day: { used_percentage: 40 },
        written_at: nowSec - 5,
      },
      claude: {
        five_hour: { used_percentage: 10, resets_at: nowSec + 600 },
        written_at: nowSec - 1,
      },
    },
  };
  const output = toolOf(parseAgyLimitsFile(JSON.stringify(families), NOW), NOW);
  assert.equal(output.status, "ok");
  assert.equal(output.source, "agy-limits.json");
  assert.deepEqual(
    output.groups.map((g) => g.name),
    ["Gemini", "Claude"],
  );
  assert.equal(output.groups[0].limits[0].remaining_percent, 4);
  assert.equal(output.measured_at, new Date((nowSec - 1) * 1000).toISOString());

  const legacy = {
    five_hour: { used_percentage: 20, resets_at: nowSec + 600 },
    written_at: nowSec - 2,
  };
  const legacyOut = toolOf(parseAgyLimitsFile(JSON.stringify(legacy), NOW), NOW);
  assert.equal(legacyOut.status, "ok");
  assert.equal(legacyOut.groups[0].name, "Antigravity");
  assert.equal(legacyOut.groups[0].limits[0].remaining_percent, 80);
});

test("claude limits file: normal, expired window, mixed windows, future, half written, missing", () => {
  const nowSec = Math.floor(NOW / 1000);
  const normal = {
    five_hour: { used_percentage: 92.0, resets_at: nowSec + 600 },
    seven_day: { used_percentage: 50, resets_at: nowSec + 2 * 86400 },
    written_at: nowSec - 10,
  };
  const parsed = parseClaudeLimits(JSON.stringify(normal), NOW);
  const out = materialize(parsed, NOW);
  assert.equal(out.status, "ok");
  assert.equal(out.source, "claude-limits.json");
  assert.equal(out.groups[0].name, "Claude");
  assert.equal(out.groups[0].limits[0].remaining_percent, 8);
  assert.equal(out.groups[0].limits[0].resets_at, new Date((nowSec + 600) * 1000).toISOString());
  assert.equal(out.groups[0].limits[0].resets_in_seconds, 600);
  assert.equal(out.groups[0].limits[1].remaining_percent, 50);
  assert.equal(out.groups[0].limits[1].resets_in_seconds, 2 * 86400);

  const old = {
    five_hour: { used_percentage: 9, resets_at: nowSec - 1 },
    seven_day: { used_percentage: 20, resets_at: nowSec - 50 },
    written_at: nowSec - 100,
  };
  const oldOut = materialize(parseClaudeLimits(JSON.stringify(old), NOW), NOW);
  assert.equal(oldOut.status, "stale");
  assert.equal(oldOut.reason, STALE_REASON);
  assert.equal(oldOut.reason, "reset since the last measurement");
  assert.deepEqual(oldOut.groups, []);
  assert.equal(oldOut.measured_at, new Date((nowSec - 100) * 1000).toISOString());

  const mixed = {
    five_hour: { used_percentage: 10, resets_at: nowSec - 1 },
    seven_day: { used_percentage: 20, resets_at: nowSec + 3600 },
    written_at: nowSec - 100,
  };
  const mixedOut = materialize(parseClaudeLimits(JSON.stringify(mixed), NOW), NOW);
  assert.equal(mixedOut.status, "ok");
  assert.equal(mixedOut.groups[0].limits.length, 1);
  assert.equal(mixedOut.groups[0].limits[0].window, "weekly");
  assert.equal(mixedOut.groups[0].limits[0].remaining_percent, 80);
  assert.deepEqual(mixedOut.groups[0].expired_windows, ["5h"]);
  const mixedText = formatText({ generated_at: "", tools: { claude: mixedOut } });
  assert.equal(
    mixedText,
    "Claude Code / Claude: weekly 80.0% left, resets in 1h\nClaude Code / Claude: 5h reset since the last measurement",
  );

  const future = { ...normal, written_at: nowSec + 3600 };
  const futureOut = materialize(parseClaudeLimits(JSON.stringify(future), NOW), NOW);
  assert.equal(futureOut.status, "unavailable");
  assert.match(futureOut.reason, /future/);

  const half = parseClaudeLimits('{"five_hour":{"used_percentage":', NOW);
  assert.equal(half.status, "unavailable");

  const outOfRange = parseClaudeLimits(JSON.stringify({ ...normal, written_at: undefined }), NOW);
  assert.equal(outOfRange.status, "unavailable");
});

test("antigravity limits file from the future is unavailable", () => {
  const nowSec = Math.floor(NOW / 1000);
  const future = {
    families: {
      gemini: {
        five_hour: { used_percentage: 50, resets_at: nowSec + 600 },
        written_at: nowSec + 3600,
      },
    },
  };
  const out = materialize(parseAgyLimitsFile(JSON.stringify(future), NOW), NOW);
  assert.equal(out.status, "unavailable");
  assert.match(out.reason, /future/);

  const oldNoReset = {
    five_hour: { used_percentage: 50 },
    written_at: nowSec - 6 * 3600,
  };
  const oldOut = materialize(parseAgyLimitsFile(JSON.stringify(oldNoReset), NOW), NOW);
  assert.equal(oldOut.status, "stale");
});

test("codex rpc result prefers default codex bucket and accepts one window", () => {
  const result = {
    accountId: "acct-secret",
    email: "private-email-value",
    rateLimitsByLimitId: {
      other: { primary: { usedPercent: 99 } },
      codex: {
        primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: 2000000000 },
        secondary: { usedPercent: 70, windowDurationMins: 10080, resets_in_seconds: 7200 },
      },
    },
  };
  const out = materialize(parseCodexRpcResult(result, NOW), NOW);
  assert.equal(out.status, "ok");
  assert.equal(out.source, "codex app-server");
  assert.equal(out.groups[0].name, "Codex CLI");
  assert.equal(out.groups[0].limits[0].remaining_percent, 60);
  assert.equal(out.groups[0].limits[1].remaining_percent, 30);
  assert.equal(out.groups[0].limits[1].resets_in_seconds, 7200);
  assert.doesNotMatch(JSON.stringify(out), /acct-secret|private-email-value/);

  const one = {
    rateLimits: {
      primary: { used_percent: 25, window_minutes: 300, resets_at: 2000000000 },
    },
  };
  const oneOut = materialize(parseCodexRpcResult(one, NOW), NOW);
  assert.equal(oneOut.status, "ok");
  assert.equal(oneOut.groups[0].limits.length, 1);
  assert.equal(oneOut.groups[0].limits[0].window, "5h");
  assert.equal(oneOut.groups[0].limits[0].remaining_percent, 75);
});

test("codex rollout line parser prefers default limits and ignores junk", () => {
  const line = JSON.stringify({
    timestamp: "2026-05-01T09:00:00Z",
    payload: {
      type: "token_count",
      info: { total_token_usage: { input_tokens: 10 } },
      rate_limits: {
        limit_id: "codex",
        primary: { used_percent: 40, window_minutes: 300, resets_at: 2000000000 },
        secondary: { used_percent: 70, window_minutes: 10080, resets_at: 2005000000 },
      },
    },
  });
  const event = parseCodexRolloutLine(line);
  assert.ok(event);
  assert.equal(event.isDefault, true);
  assert.equal(event.limits.length, 2);
  assert.equal(event.limits[0].remainingPercent, 60);
  assert.equal(parseCodexRolloutLine("not json"), null);
  assert.equal(parseCodexRolloutLine(JSON.stringify({ payload: { type: "message" } })), null);
});

test("antigravity models are read from the group description sentence", () => {
  const payload = {
    command: {
      data: {
        groups: [
          {
            name: "Gemini Models",
            description: "Models within this group: A, B, C (D)",
            buckets: [{ window: "5h", remaining_fraction: 0.5, reset_time: "2026-05-01T12:00:00Z" }],
          },
          {
            name: "Other Models",
            description: "Some other sentence: X, Y",
            buckets: [{ window: "5h", remaining_fraction: 0.5, reset_time: "2026-05-01T12:00:00Z" }],
          },
          {
            name: "Explicit Models",
            models: ["Array Model"],
            description: "Models within this group: Ignored, Also Ignored",
            buckets: [{ window: "5h", remaining_fraction: 0.5, reset_time: "2026-05-01T12:00:00Z" }],
          },
        ],
      },
    },
  };
  const output = materialize(parseAgyUsage(JSON.stringify(payload), NOW), NOW);
  assert.deepEqual(output.groups[0].models, ["A", "B", "C (D)"]);
  assert.equal(output.groups[1].models, undefined);
  assert.deepEqual(output.groups[2].models, ["Array Model"]);
});

test("age_seconds is reported per tool and old readings say how long ago", () => {
  const oldMeasured = NOW - (3 * 3600 + 5 * 60) * 1000;
  const reading = {
    status: "ok",
    source: "claude-limits.json",
    measuredAt: oldMeasured,
    groups: [
      {
        name: "Claude",
        limits: [{ window: "5h", remainingPercent: 50, resetsAt: Math.floor(NOW / 1000) + 600 }],
      },
    ],
  };
  const oldOut = materialize(reading, NOW);
  assert.equal(oldOut.age_seconds, 11100);
  const oldText = formatText({ generated_at: "", tools: { claude: oldOut } });
  assert.equal(
    oldText,
    "Claude Code / Claude: 5h 50.0% left, resets in 10m, measured 3h 5m ago",
  );

  const freshOut = materialize({ ...reading, measuredAt: NOW - 5 * 60 * 1000 }, NOW);
  assert.equal(freshOut.age_seconds, 300);
  const freshText = formatText({ generated_at: "", tools: { claude: freshOut } });
  assert.equal(freshText, "Claude Code / Claude: 5h 50.0% left, resets in 10m");

  const noneOut = materialize({ status: "unavailable", reason: "x", source: "none", measuredAt: null, groups: [] }, NOW);
  assert.equal(noneOut.age_seconds, null);
});

test("external group and model names must match the strict name form", () => {
  const realPayload = {
    command: {
      data: {
        groups: [
          {
            name: "Gemini Models",
            description: "Models within this group: Gemini Neon, Orchestrator (Carbon)",
            buckets: [{ window: "5h", remaining_fraction: 0.5, reset_time: "2026-05-01T12:00:00Z" }],
          },
          {
            name: "Claude and GPT models",
            models: ["Claude Opus 5.5"],
            buckets: [{ window: "weekly", remaining_fraction: 0.5, reset_time: "2026-05-08T12:00:00Z" }],
          },
        ],
      },
    },
  };
  const realOut = materialize(parseAgyUsage(JSON.stringify(realPayload), NOW), NOW);
  assert.deepEqual(realOut.groups.map((g) => g.name), ["Gemini Models", "Claude and GPT models"]);
  assert.deepEqual(realOut.groups[0].models, ["Gemini Neon", "Orchestrator (Carbon)"]);
  assert.deepEqual(realOut.groups[1].models, ["Claude Opus 5.5"]);

  const hostilePayload = {
    command: {
      data: {
        groups: [
          {
            name: "Team of group@canary in /canary/group/path",
            description:
              "Models within this group: bad@email, slash/path, back\\slash, colon:name, " +
              "aaaaaaaaaaaaaaaaaaaaaaaaa, abc12345678901234567, Good Model (X), Orchestrator (Carbon)",
            buckets: [{ window: "5h", remaining_fraction: 0.5, reset_time: "2026-05-01T12:00:00Z" }],
          },
          {
            name: "Second Group",
            models: ["bad@email", "abc12345678901234567"],
            buckets: [{ window: "5h", remaining_fraction: 0.5, reset_time: "2026-05-01T12:00:00Z" }],
          },
          {
            name: "bad/name/here",
            buckets: [{ window: "5h", remaining_fraction: 0.5, reset_time: "2026-05-01T12:00:00Z" }],
          },
        ],
      },
    },
  };
  const hostileOut = materialize(parseAgyUsage(JSON.stringify(hostilePayload), NOW), NOW);
  assert.deepEqual(hostileOut.groups.map((g) => g.name), ["Group 1", "Second Group", "Group 3"]);
  assert.deepEqual(hostileOut.groups[0].models, ["Good Model (X)", "Orchestrator (Carbon)"]);
  assert.equal(hostileOut.groups[1].models, undefined);
  const blob = JSON.stringify(hostileOut);
  assert.equal(blob.includes("canary"), false);
  assert.equal(blob.includes("bad@email"), false);
  assert.equal(blob.includes("/canary/"), false);
});

test("agy-limits.json family names also pass through the strict name form", () => {
  const nowSec = Math.floor(NOW / 1000);
  const payload = {
    families: {
      "group@canary/name": {
        five_hour: { used_percentage: 10, resets_at: nowSec + 600 },
        written_at: nowSec - 5,
      },
      claude: {
        five_hour: { used_percentage: 10, resets_at: nowSec + 600 },
        written_at: nowSec - 4,
      },
    },
  };
  const out = materialize(parseAgyLimitsFile(JSON.stringify(payload), NOW), NOW);
  assert.deepEqual(out.groups.map((g) => g.name), ["Group 1", "Claude"]);
});

test("a group with only expired windows stays while another group is live", () => {
  const payload = {
    command: {
      data: {
        groups: [
          {
            name: "Expired Group",
            buckets: [
              { window: "5h", remaining_fraction: 0.5, reset_time: new Date(NOW - 1000).toISOString() },
              { window: "weekly", remaining_fraction: 0.5, reset_time: new Date(NOW - 2000).toISOString() },
            ],
          },
          {
            name: "Live Group",
            buckets: [
              { window: "5h", remaining_fraction: 0.5, reset_time: new Date(NOW + 600 * 1000).toISOString() },
            ],
          },
        ],
      },
    },
  };
  const out = materialize(parseAgyUsage(JSON.stringify(payload), NOW), NOW);
  assert.equal(out.status, "ok");
  assert.equal(out.groups.length, 2);
  assert.deepEqual(out.groups[0].limits, []);
  assert.deepEqual(out.groups[0].expired_windows, ["5h", "weekly"]);
  assert.equal(out.groups[1].name, "Live Group");
  assert.equal(out.groups[1].limits.length, 1);
  const text = formatText({ generated_at: "", tools: { antigravity: out } });
  assert.equal(
    text,
    "Antigravity / Live Group: 5h 50.0% left, resets in 10m\n" +
      "Antigravity / Expired Group: 5h reset since the last measurement\n" +
      "Antigravity / Expired Group: weekly reset since the last measurement",
  );

  const allExpired = {
    name: "Only Group",
    limits: [
      { window: "5h", remainingPercent: 50, resetsAt: Math.floor(NOW / 1000) - 10 },
    ],
  };
  const stale = materialize(
    { status: "ok", source: "test", measuredAt: NOW, groups: [allExpired] },
    NOW,
  );
  assert.equal(stale.status, "stale");
  assert.deepEqual(stale.groups, []);
});

test("paths: usage dir on Linux, macOS, Windows and override", () => {
  assert.equal(
    usageDir({ platform: "linux", env: { XDG_DATA_HOME: "/xdg" }, home: "/srv/user" }),
    "/xdg/dev.yerminal.workspace/agent-usage",
  );
  assert.equal(
    usageDir({ platform: "linux", env: {}, home: "/srv/user" }),
    "/srv/user/.local/share/dev.yerminal.workspace/agent-usage",
  );
  assert.equal(
    usageDir({ platform: "darwin", env: {}, home: "/Users/user" }),
    "/Users/user/Library/Application Support/dev.yerminal.workspace/agent-usage",
  );
  assert.equal(
    usageDir({
      platform: "win32",
      env: { APPDATA: "C:\\Users\\user\\AppData\\Roaming" },
      home: "C:\\Users\\user",
    }),
    "C:\\Users\\user\\AppData\\Roaming\\dev.yerminal.workspace\\agent-usage",
  );
  assert.equal(
    usageDir({
      platform: "win32",
      env: { YERMINAL_USAGE_DIR: "D:\\Usage Data" },
      home: "C:\\Users\\user",
    }),
    "D:\\Usage Data",
  );
});

test("windows command lookup tries launchable PATHEXT order and .cmd shims", () => {
  assert.deepEqual(candidateNames("codex", undefined, true), [
    "codex.com",
    "codex.exe",
    "codex.bat",
    "codex.cmd",
    "codex",
  ]);
  assert.deepEqual(candidateNames("codex", ".EXE;.CMD;.TXT", true), ["codex.exe", "codex.cmd", "codex"]);
  assert.deepEqual(candidateNames("codex", undefined, false), ["codex"]);

  const files = new Set(["C:\\bin\\codex", "C:\\bin\\codex.cmd"]);
  const found = findInDirs(
    "codex",
    ["C:\\bin"],
    ".COM;.EXE;.BAT;.CMD",
    true,
    (candidate) => files.has(candidate),
    (dir, name) => `${dir}\\${name}`,
  );
  assert.equal(found, "C:\\bin\\codex.cmd");

  const spec = commandSpec(
    "C:\\Program Files\\agy.cmd",
    ["usage", "--json"],
    "win32",
    { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
  );
  assert.equal(spec.file, "C:\\Windows\\System32\\cmd.exe");
  assert.deepEqual(spec.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.equal(spec.windowsVerbatimArguments, true);
  assert.equal(spec.args[3], '""C:\\Program Files\\agy.cmd" usage --json"');
  const plain = commandSpec("C:\\bin\\codex.cmd", ["app-server"], "win32", { ComSpec: "cmd.exe" });
  assert.equal(plain.file, "cmd.exe");
  assert.equal(plain.windowsVerbatimArguments, true);
  assert.equal(plain.args[3], '"C:\\bin\\codex.cmd app-server"');
  const tricky = commandSpec("C:\\R&D (100%)\\codex.cmd", ["app-server"], "win32", { ComSpec: "cmd.exe" });
  assert.equal(tricky.windowsVerbatimArguments, true);
  assert.equal(tricky.args[3], '""C:\\R&D (100%)\\codex.cmd" app-server"');
  const percentOnly = commandSpec("C:\\Tools\\100%\\codex.cmd", ["app-server"], "win32", { ComSpec: "cmd.exe" });
  assert.equal(percentOnly.args[3], '""C:\\Tools\\100%\\codex.cmd" app-server"');
  const direct = commandSpec("/usr/bin/agy", ["usage"], "linux", {});
  assert.equal(direct.windowsVerbatimArguments, false);
  assert.deepEqual(direct, { file: "/usr/bin/agy", args: ["usage"], windowsVerbatimArguments: false });

  assert.equal(
    codexHome({ platform: "win32", env: { CODEX_HOME: "D:\\Codex" }, home: "C:\\Users\\user" }),
    "D:\\Codex",
  );
  assert.equal(
    codexHome({ platform: "win32", env: { CODEX_HOME: "relative" }, home: "C:\\Users\\user" }),
    "C:\\Users\\user\\.codex",
  );
});
