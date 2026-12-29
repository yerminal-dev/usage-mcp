import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AGY_OK_SCRIPT, makeTemp, testEnv, writeJson, writeScript } from "./helpers.mjs";

const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));

function startServer(env) {
  const child = spawn(process.execPath, [entry], { stdio: ["pipe", "pipe", "pipe"], env });
  child.stdout.setEncoding("utf8");
  let buf = "";
  const waiters = new Map();
  const seen = new Map();
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined) {
        if (waiters.has(msg.id)) waiters.get(msg.id)(msg);
        else seen.set(msg.id, msg);
      }
    }
  });
  const send = (msg) => child.stdin.write(JSON.stringify(msg) + "\n");
  const request = (id, method, params) => {
    send({ jsonrpc: "2.0", id, method, params });
    return new Promise((res, rej) => {
      if (seen.has(id)) return res(seen.get(id));
      const t = setTimeout(() => rej(new Error(`no reply for ${method}`)), 10_000);
      waiters.set(id, (m) => {
        clearTimeout(t);
        res(m);
      });
    });
  };
  return { child, send, request };
}

test("stdio server: initialize, tools/list and tools/call with structured and text output", async (t) => {
  const root = makeTemp(t);
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  writeScript(bin, "agy", AGY_OK_SCRIPT);

  const nowSec = Math.floor(Date.now() / 1000);
  const claudeFile = path.join(home, ".local", "share", "dev.yerminal.workspace", "agent-usage", "claude-limits.json");
  writeJson(claudeFile, {
    five_hour: { used_percentage: 92.0, resets_at: nowSec + 601 },
    seven_day: { used_percentage: 50, resets_at: nowSec + 2 * 86400 + 1 },
    written_at: nowSec,
  });

  const env = testEnv(home, bin);
  const { child, send, request } = startServer(env);
  try {
    const init = await request(1, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    });
    assert.equal(init.result.serverInfo.name, "yerminal-usage");
    assert.equal(init.result.serverInfo.version, pkg.version);
    send({ jsonrpc: "2.0", method: "notifications/initialized" });

    const list = await request(2, "tools/list", {});
    const names = list.result.tools.map((tool) => tool.name);
    assert.deepEqual(names, ["get_usage"]);
    const tool = list.result.tools[0];
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.match(tool.description, /before opening sub-agents or starting long work/i);
    assert.match(tool.description, /not Windows Terminal/);
    assert.match(tool.description, /age_seconds/);
    assert.match(tool.description, /10 minutes/);
    assert.deepEqual(tool.inputSchema.properties.tools.items.enum, [
      "claude",
      "codex",
      "antigravity",
      "opencode",
    ]);
    assert.ok(tool.inputSchema.properties.max_age_seconds);
    assert.ok(tool.outputSchema);

    const call = await request(3, "tools/call", {
      name: "get_usage",
      arguments: { tools: ["antigravity", "claude", "opencode"], max_age_seconds: 0 },
    });
    assert.equal(call.result.isError, undefined);
    assert.ok(call.result.structuredContent);
    const tools = call.result.structuredContent.tools;
    assert.equal(tools.antigravity.status, "ok");
    assert.equal(tools.antigravity.groups[0].name, "Gemini Models");
    assert.equal(tools.antigravity.groups[0].limits[0].remaining_percent, 80);
    assert.equal(tools.claude.status, "ok");
    assert.equal(typeof tools.claude.age_seconds, "number");
    assert.equal(tools.claude.groups[0].limits[0].remaining_percent, 8);
    assert.equal(tools.opencode.status, "unavailable");
    assert.equal(Object.keys(tools).includes("codex"), false);
    const text = call.result.content[0].text;
    const lines = text.split("\n");
    assert.match(lines[0], /^Claude Code \/ Claude: 5h 8\.0% left, resets in 10m/);
    assert.match(lines[1], /^Claude Code \/ Claude: weekly 50\.0% left, resets in 2d/);
    assert.match(lines[2], /^Antigravity \/ Gemini Models: weekly 55\.0% left, resets in /);
    assert.match(lines[3], /^Antigravity \/ Gemini Models: 5h 80\.0% left, resets in /);
    assert.equal(lines[4], "OpenCode: unavailable - OpenCode does not expose rate limits");
  } finally {
    child.kill();
  }
});

test("stdio server returns unavailable lines when no tools found", async (t) => {
  const root = makeTemp(t);
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  const env = testEnv(home, bin);
  const { child, send, request } = startServer(env);
  try {
    await request(1, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    const call = await request(2, "tools/call", {
      name: "get_usage",
      arguments: { tools: ["opencode"] },
    });
    assert.equal(call.result.isError, undefined);
    assert.equal(call.result.structuredContent.tools.opencode.status, "unavailable");
    assert.equal(call.result.content[0].text, "OpenCode: unavailable - OpenCode does not expose rate limits");
  } finally {
    child.kill();
  }
});

test("stdin close kills running child trees and ends the server within 1 s", async (t) => {
  const root = makeTemp(t);
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const pidFile = path.join(root, "pids.txt");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  writeScript(
    bin,
    "agy",
    `#!/usr/bin/env node
const { spawn } = require("child_process");
const fs = require("fs");
const child = spawn("sleep", ["30"], { stdio: "inherit" });
fs.writeFileSync(process.env.PID_FILE, process.pid + " " + child.pid + "\\n");
setInterval(() => {}, 1000);
`,
  );
  const env = testEnv(home, bin, { PID_FILE: pidFile });
  const { child, request, send } = startServer(env);
  let pids = [];
  try {
    await request(1, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "get_usage", arguments: { tools: ["antigravity"], max_age_seconds: 0 } },
    });
    const deadline = Date.now() + 3000;
    while (!fs.existsSync(pidFile) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(fs.existsSync(pidFile), true, "fake agy should have started");
    pids = fs.readFileSync(pidFile, "utf8").trim().split(/\s+/).map(Number);
    const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
    const started = Date.now();
    child.stdin.end();
    const result = await Promise.race([
      exited,
      new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 1500)),
    ]);
    const elapsed = Date.now() - started;
    assert.equal(result.timeout, undefined, "server should exit after stdin closes");
    assert.ok(elapsed < 1000, `server exit took ${elapsed} ms`);
    const deadDeadline = Date.now() + 1000;
    for (const pid of pids) {
      let alive = true;
      while (Date.now() < deadDeadline) {
        try {
          process.kill(pid, 0);
        } catch (err) {
          if (err.code === "ESRCH") alive = false;
        }
        if (!alive) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(alive, false, `pid ${pid} should be killed`);
    }
  } finally {
    child.kill();
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  }
});
