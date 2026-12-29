// Claude Code limits: Yerminal's claude-limits.json only (Claude has no limit command).

import path from "node:path";
import { readFileBounded } from "./fileutil.js";
import { usageDir, type PlatformOptions } from "./paths.js";
import type { RawGroup, RawLimit, Reading } from "./types.js";
import { unavailable } from "./types.js";

const MAX_FILE_BYTES = 256 * 1024;
const FUTURE_SKEW_MS = 60_000;

export interface SourceOptions extends PlatformOptions {
  now: () => number;
  timeoutMs: number;
}

function parseWindow(value: unknown): { remaining: number; resetsAt: number } | null {
  if (typeof value !== "object" || value === null) return null;
  const obj = value as Record<string, unknown>;
  const used = obj.used_percentage;
  const resets = obj.resets_at;
  if (typeof used !== "number" || !Number.isFinite(used) || used < 0) return null;
  if (typeof resets !== "number" || !Number.isFinite(resets) || resets <= 0) return null;
  return {
    remaining: Math.min(100, Math.max(0, 100 - used)),
    resetsAt: Math.floor(resets),
  };
}

/** Parses the JSON text of Yerminal's claude-limits.json. */
export function parseClaudeLimits(text: string, nowMs: number): Reading {
  const source = "claude-limits.json";
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return unavailable("claude-limits.json could not be read", source);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return unavailable("claude-limits.json could not be read", source);
  }
  const obj = value as Record<string, unknown>;
  const writtenAt = obj.written_at;
  if (typeof writtenAt !== "number" || !Number.isFinite(writtenAt) || writtenAt <= 0) {
    return unavailable("claude-limits.json has no measurement time", source);
  }
  if (writtenAt * 1000 > nowMs + FUTURE_SKEW_MS) {
    return unavailable("claude-limits.json has a measurement time in the future", source);
  }

  const limits: RawLimit[] = [];
  const fiveHour = parseWindow(obj.five_hour);
  if (fiveHour) limits.push({ window: "5h", remainingPercent: fiveHour.remaining, resetsAt: fiveHour.resetsAt });
  const sevenDay = parseWindow(obj.seven_day);
  if (sevenDay) limits.push({ window: "weekly", remainingPercent: sevenDay.remaining, resetsAt: sevenDay.resetsAt });
  if (limits.length === 0) {
    return unavailable("claude-limits.json has no limits", source);
  }

  const group: RawGroup = { name: "Claude", limits };
  return {
    status: "ok",
    source,
    measuredAt: Math.floor(writtenAt * 1000),
    groups: [group],
  };
}

export function readClaude(options: SourceOptions): Reading {
  const source = "claude-limits.json";
  const file = path.join(usageDir(options), "claude-limits.json");
  const read = readFileBounded(file, MAX_FILE_BYTES);
  if (read.kind === "missing") {
    return unavailable(
      "claude-limits.json was not found; turn on Agent usage in Yerminal to collect Claude limits",
      source,
    );
  }
  if (read.kind === "too_large") return unavailable("claude-limits.json was too large", source);
  if (read.kind !== "ok") return unavailable("claude-limits.json could not be read", source);
  return parseClaudeLimits(read.data.toString("utf8"), options.now());
}
