// Antigravity limits: live `agy usage --json`, with Yerminal's agy-limits.json as fallback.

import path from "node:path";
import { readFileBounded } from "./fileutil.js";
import { childEnv, commandSpec, resolveExecutable, usageDir } from "./paths.js";
import { ProcError, runCommand } from "./process.js";
import type { RawGroup, RawLimit, Reading } from "./types.js";
import { unavailable } from "./types.js";
import type { SourceOptions } from "./claude.js";

const MAX_FILE_BYTES = 256 * 1024;
const FUTURE_SKEW_MS = 60_000;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function classifyErrorText(text: string): string {
  const lower = text.toLowerCase();
  const auth = [
    "sign in",
    "signed in",
    "log in",
    "logged in",
    "authentication required",
    "not authenticated",
    "unauthenticated",
    "unauthorized",
    "login required",
  ];
  if (auth.some((needle) => lower.includes(needle))) return "Antigravity CLI is not signed in";
  const old = [
    "unrecognized subcommand",
    "unknown subcommand",
    "unknown command",
    "invalid subcommand",
    "flag provided but not defined",
    "unknown flag",
    "unexpected argument",
    "unrecognized option",
    "usage of agy:",
  ];
  if (old.some((needle) => lower.includes(needle))) return "Antigravity CLI is too old";
  return "Antigravity CLI failed";
}

function parseWindowKind(raw: unknown): "5h" | "weekly" | null {
  if (typeof raw !== "string") return null;
  const lower = raw.trim().toLowerCase();
  if (lower === "5h" || lower === "5-hour" || lower === "5_hour" || lower === "five_hour") return "5h";
  if (lower === "weekly" || lower === "week" || lower === "7d" || lower === "seven_day") return "weekly";
  return null;
}

function extractModelArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const models: string[] = [];
  for (const item of raw) {
    let name: string | undefined;
    if (typeof item === "string") name = item;
    else {
      const obj = asRecord(item);
      if (obj) {
        for (const key of ["name", "id", "display_name", "displayName", "model"]) {
          if (typeof obj[key] === "string") {
            name = obj[key] as string;
            break;
          }
        }
      }
    }
    if (name && name.trim() !== "") {
      const trimmed = name.trim();
      if (!models.includes(trimmed)) models.push(trimmed);
    }
  }
  return models.length > 0 ? models : undefined;
}

const MODELS_PREFIX = "Models within this group:";

function extractModelsFromDescription(description: string): string[] | undefined {
  if (!description.startsWith(MODELS_PREFIX)) return undefined;
  const rest = description.slice(MODELS_PREFIX.length).trim();
  if (rest === "") return undefined;
  const models: string[] = [];
  for (const part of rest.split(",")) {
    const name = part.trim();
    if (name === "") continue;
    if (!models.includes(name)) models.push(name);
  }
  return models.length > 0 ? models : undefined;
}

function extractModels(group: Record<string, unknown>): string[] | undefined {
  const fromArray = extractModelArray(group.models);
  if (fromArray) return fromArray;
  if (typeof group.description === "string") return extractModelsFromDescription(group.description);
  return undefined;
}

function parseCommandLeaf(bucket: Record<string, unknown>, observedAtSec: number): RawLimit | null {
  if (bucket.disabled === true) return null;
  const kind = parseWindowKind(bucket.window);
  if (!kind) return null;
  const fraction = bucket.remaining_fraction ?? bucket.remainingFraction;
  if (typeof fraction !== "number" || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) return null;
  const limit: RawLimit = { window: kind, remainingPercent: fraction * 100 };

  const resetRaw = bucket.reset_time ?? bucket.resetTime;
  if (typeof resetRaw === "string") {
    const ms = Date.parse(resetRaw);
    if (Number.isFinite(ms) && ms > 0) limit.resetsAt = Math.floor(ms / 1000);
  }
  if (limit.resetsAt === undefined) {
    const secsRaw = bucket.reset_in_seconds ?? bucket.resetInSeconds;
    if (typeof secsRaw === "number" && Number.isFinite(secsRaw) && secsRaw >= 0) {
      const at = observedAtSec + Math.round(secsRaw);
      if (at > 0) limit.resetsAt = at;
    }
  }
  return limit;
}

/** Parses stdout of `agy usage --json`. */
export function parseAgyUsage(text: string, observedAtMs: number): Reading {
  const source = "agy usage --json";
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return unavailable("Antigravity returned invalid JSON", source);
  }
  const root = asRecord(value);
  if (!root) return unavailable("Antigravity returned an unexpected response", source);

  const status = root.status;
  if (typeof status === "string" && status.toLowerCase() !== "success") {
    const message = [root.error, root.message, root.response].filter((v) => typeof v === "string").join(" ");
    return unavailable(classifyErrorText(message), source);
  }

  const command = asRecord(root.command);
  const commandData = command ? asRecord(command.data) : null;
  const data = asRecord(root.data);
  const groupsRaw = commandData?.groups ?? data?.groups ?? root.groups;
  if (!Array.isArray(groupsRaw)) return unavailable("Antigravity returned no limits", source);

  const observedAtSec = Math.floor(observedAtMs / 1000);
  const groups: RawGroup[] = [];
  for (const item of groupsRaw) {
    const groupObj = asRecord(item);
    if (!groupObj) continue;
    const bucketsRaw = groupObj.buckets;
    if (!Array.isArray(bucketsRaw)) continue;
    const byWindow = new Map<"5h" | "weekly", RawLimit>();
    for (const bucketRaw of bucketsRaw) {
      const bucket = asRecord(bucketRaw);
      if (!bucket) continue;
      const limit = parseCommandLeaf(bucket, observedAtSec);
      if (!limit) continue;
      const existing = byWindow.get(limit.window);
      if (!existing || limit.remainingPercent < existing.remainingPercent) {
        byWindow.set(limit.window, limit);
      }
    }
    if (byWindow.size === 0) continue;
    const limits: RawLimit[] = [];
    const five = byWindow.get("5h");
    const week = byWindow.get("weekly");
    if (five) limits.push(five);
    if (week) limits.push(week);
    const nameRaw = typeof groupObj.name === "string" ? groupObj.name.trim() : "";
    const group: RawGroup = { name: nameRaw || "Antigravity", limits };
    const models = extractModels(groupObj);
    if (models) group.models = models;
    groups.push(group);
  }
  if (groups.length === 0) return unavailable("Antigravity returned no limits", source);
  return { status: "ok", source, measuredAt: observedAtMs, groups };
}

function storedWindow(value: unknown): { remaining: number; resetsAt?: number } | null {
  const obj = asRecord(value);
  if (!obj) return null;
  const used = obj.used_percentage;
  if (typeof used !== "number" || !Number.isFinite(used) || used < 0) return null;
  const out: { remaining: number; resetsAt?: number } = {
    remaining: Math.min(100, Math.max(0, 100 - used)),
  };
  if (typeof obj.resets_at === "number" && Number.isFinite(obj.resets_at) && obj.resets_at > 0) {
    out.resetsAt = Math.floor(obj.resets_at);
  }
  return out;
}

function storedGroup(name: string, entry: Record<string, unknown>): { group: RawGroup; writtenAt: number } | null {
  const limits: RawLimit[] = [];
  const five = storedWindow(entry.five_hour);
  if (five) limits.push({ window: "5h", remainingPercent: five.remaining, resetsAt: five.resetsAt });
  const week = storedWindow(entry.seven_day);
  if (week) limits.push({ window: "weekly", remainingPercent: week.remaining, resetsAt: week.resetsAt });
  if (limits.length === 0) return null;
  const writtenAt =
    typeof entry.written_at === "number" && Number.isFinite(entry.written_at) && entry.written_at >= 0
      ? entry.written_at
      : 0;
  return { group: { name, limits }, writtenAt };
}

function familyName(family: string): string {
  if (family === "") return "Antigravity";
  return family.charAt(0).toUpperCase() + family.slice(1);
}

/** Parses Yerminal's agy-limits.json (families format and legacy top-level format). */
export function parseAgyLimitsFile(text: string, nowMs: number): Reading {
  const source = "agy-limits.json";
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return unavailable("agy-limits.json could not be read", source);
  }
  const root = asRecord(value);
  if (!root) return unavailable("agy-limits.json could not be read", source);

  const families = asRecord(root.families);
  if (families && Object.keys(families).length > 0) {
    const groups: RawGroup[] = [];
    let maxWrittenAt = 0;
    let sawFuture = false;
    for (const [family, rawEntry] of Object.entries(families)) {
      const entry = asRecord(rawEntry);
      if (!entry) continue;
      const parsed = storedGroup(familyName(family), entry);
      if (!parsed) continue;
      if (parsed.writtenAt * 1000 > nowMs + FUTURE_SKEW_MS) {
        sawFuture = true;
        continue;
      }
      groups.push(parsed.group);
      if (parsed.writtenAt > maxWrittenAt) maxWrittenAt = parsed.writtenAt;
    }
    if (groups.length === 0) {
      if (sawFuture) return unavailable("agy-limits.json has a measurement time in the future", source);
      return unavailable("agy-limits.json has no limits", source);
    }
    return {
      status: "ok",
      source,
      measuredAt: maxWrittenAt > 0 ? Math.floor(maxWrittenAt * 1000) : null,
      groups,
    };
  }

  const legacy = storedGroup("Antigravity", root);
  if (!legacy) return unavailable("agy-limits.json has no limits", source);
  if (legacy.writtenAt * 1000 > nowMs + FUTURE_SKEW_MS) {
    return unavailable("agy-limits.json has a measurement time in the future", source);
  }
  return {
    status: "ok",
    source,
    measuredAt: legacy.writtenAt > 0 ? Math.floor(legacy.writtenAt * 1000) : null,
    groups: [legacy.group],
  };
}

function readAgyFallback(options: SourceOptions): Reading {
  const source = "agy-limits.json";
  const file = path.join(usageDir(options), "agy-limits.json");
  const read = readFileBounded(file, MAX_FILE_BYTES);
  if (read.kind === "missing") return unavailable("agy-limits.json was not found", source);
  if (read.kind === "too_large") return unavailable("agy-limits.json was too large", source);
  if (read.kind !== "ok") return unavailable("agy-limits.json could not be read", source);
  return parseAgyLimitsFile(read.data.toString("utf8"), options.now());
}

function procReason(err: unknown): string {
  if (err instanceof ProcError) {
    switch (err.kind) {
      case "not_found":
        return "Antigravity CLI not found";
      case "timeout":
        return "Antigravity CLI timed out";
      case "too_large":
        return "Antigravity CLI output was too large";
      default:
        return "Antigravity CLI could not be started";
    }
  }
  return "Antigravity CLI failed";
}

export async function readAntigravity(options: SourceOptions): Promise<Reading> {
  let primaryReason = "Antigravity CLI not found";
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = options.home ?? "";
  const executable = resolveExecutable("agy", { platform, env, home });
  if (executable) {
    const spec = commandSpec(executable, ["usage", "--json"], platform, env);
    try {
      const result = await runCommand(spec.file, spec.args, {
        env: childEnv(env, executable, platform),
        timeoutMs: options.timeoutMs,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
      });
      const observedAt = options.now();
      if (result.code !== 0) {
        const combined = `${result.stdout.toString("utf8")} ${result.stderr}`;
        primaryReason = classifyErrorText(combined);
      } else {
        const reading = parseAgyUsage(result.stdout.toString("utf8"), observedAt);
        if (reading.status === "ok") return reading;
        primaryReason = reading.reason ?? "Antigravity returned no limits";
      }
    } catch (err) {
      primaryReason = procReason(err);
    }
  }

  const fallback = readAgyFallback(options);
  if (fallback.status === "ok") return fallback;
  const fallbackReason = fallback.reason ?? "agy-limits.json is unavailable";
  const combinedReason =
    fallbackReason === "agy-limits.json was not found"
      ? primaryReason
      : `${primaryReason}; ${fallbackReason}`;
  return unavailable(combinedReason, "none");
}
