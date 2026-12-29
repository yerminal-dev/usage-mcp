import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function makeTemp(t, prefix = "yum-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function writeScript(dir, name, body) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, body, { mode: 0o755 });
  return file;
}

export function testEnv(home, binDir, extra = {}) {
  const env = {
    ...process.env,
    HOME: home,
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    APPDATA: path.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(home, "AppData", "Local"),
    PATH: `${binDir}:/usr/bin:/bin`,
    ...extra,
  };
  delete env.YERMINAL_USAGE_DIR;
  delete env.CODEX_HOME;
  if (extra.YERMINAL_USAGE_DIR !== undefined) env.YERMINAL_USAGE_DIR = extra.YERMINAL_USAGE_DIR;
  if (extra.CODEX_HOME !== undefined) env.CODEX_HOME = extra.CODEX_HOME;
  return env;
}

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

export const AGY_OK_SCRIPT = `#!/usr/bin/env node
const fs = require("fs");
if (process.env.COUNTER_FILE) fs.appendFileSync(process.env.COUNTER_FILE, "x\\n");
if (process.env.SECRET_STDERR) process.stderr.write(process.env.SECRET_STDERR);
const reset = new Date(Date.now() + 9200 * 1000).toISOString();
const resetWeek = new Date(Date.now() + 7 * 86400 * 1000).toISOString();
const payload = {
  status: "success",
  email: "private-email-value",
  route: "/srv/private/path",
  command: {
    data: {
      groups: [
        {
          name: "Gemini Models",
          models: [{ name: "gemini-2.5-pro" }, { id: "gemini-3-flash" }],
          buckets: [
            { id: "5h", window: "5h", remaining_fraction: 0.8, reset_time: reset },
            { id: "weekly", window: "weekly", remaining_fraction: 0.55, reset_time: resetWeek }
          ]
        }
      ]
    }
  }
};
process.stdout.write(JSON.stringify(payload));
`;
