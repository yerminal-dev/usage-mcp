// Codex limits: `codex app-server` JSON-RPC, with the newest rollout log as fallback.

import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readTailBounded } from "./fileutil.js";
import { childEnv, codexHome, commandSpec, resolveExecutable } from "./paths.js";
import { killProcessTree, ProcError } from "./process.js";
import type { RawGroup, RawLimit, Reading, WindowKind } from "./types.js";
import { unavailable } from "./types.js";
import type { SourceOptions } from "./claude.js";
import { VERSION } from "./version.js";

const MAX_RPC_LINE_BYTES = 256 * 1024;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const TAIL_CHUNK_MAX = 8 * 1024 * 1024;
const FIVE_HOUR_MINUTES = 300;
const WEEK_MINUTES = 10_080;
const RPC_TIMEOUT_MS = 15_000;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

interface ParsedWindow {
  usedPercent: number;
  windowMinutes: number;
  resetsAt?: number;
}

function present(obj: Record<string, unknown>, keys: string[]): { present: boolean; value: unknown } {
  for (const key of keys) {
    if (key in obj) return { present: true, value: obj[key] };
  }
  return { present: false, value: undefined };
}

function parseCodexWindow(value: unknown, defaultMinutes: number, observedAtSec: number): ParsedWindow | null {
  const obj = asRecord(value);
  if (!obj) return null;
  const usedRaw = obj.usedPercent ?? obj.used_percent;
  if (typeof usedRaw !== "number" || !Number.isFinite(usedRaw) || usedRaw < 0) return null;

  const rawMinutes = present(obj, [
    "windowDurationMins",
    "window_duration_mins",
    "windowMinutes",
    "window_minutes",
  ]);
  let windowMinutes = defaultMinutes;
  if (rawMinutes.present && rawMinutes.value !== null && rawMinutes.value !== undefined) {
    if (typeof rawMinutes.value !== "number" || !Number.isFinite(rawMinutes.value) || rawMinutes.value <= 0) {
      return null;
    }
    windowMinutes = Math.round(rawMinutes.value);
  }

  let resetsAt: number | undefined;
  const rawReset = present(obj, ["resetsAt", "resets_at", "resetAt", "reset_at"]);
  if (rawReset.present && rawReset.value !== null && rawReset.value !== undefined) {
    if (typeof rawReset.value !== "number" || !Number.isFinite(rawReset.value) || rawReset.value <= 0) {
      return null;
    }
    resetsAt = Math.floor(rawReset.value);
  } else {
    const rawIn = present(obj, ["resetsInSeconds", "resets_in_seconds"]);
    if (rawIn.present && rawIn.value !== null && rawIn.value !== undefined) {
      if (typeof rawIn.value !== "number" || !Number.isFinite(rawIn.value) || rawIn.value < 0) {
        return null;
      }
      resetsAt = observedAtSec + Math.floor(rawIn.value);
    }
  }

  return { usedPercent: usedRaw, windowMinutes, resetsAt };
}

function windowKind(minutes: number, slot: "primary" | "secondary"): WindowKind {
  if (minutes === WEEK_MINUTES) return "weekly";
  if (minutes === FIVE_HOUR_MINUTES) return "5h";
  return slot === "secondary" ? "weekly" : "5h";
}

interface SnapshotLimits {
  limits: RawLimit[];
}

function snapshotLimits(value: unknown, observedAtSec: number): SnapshotLimits | null {
  const obj = asRecord(value);
  if (!obj) return null;
  const primary = parseCodexWindow(obj.primary, FIVE_HOUR_MINUTES, observedAtSec);
  const secondary = parseCodexWindow(obj.secondary, WEEK_MINUTES, observedAtSec);
  const byWindow = new Map<WindowKind, RawLimit>();
  const add = (parsed: ParsedWindow | null, slot: "primary" | "secondary") => {
    if (!parsed) return;
    const kind = windowKind(parsed.windowMinutes, slot);
    const limit: RawLimit = {
      window: kind,
      remainingPercent: Math.min(100, Math.max(0, 100 - parsed.usedPercent)),
    };
    if (parsed.resetsAt !== undefined) limit.resetsAt = parsed.resetsAt;
    const existing = byWindow.get(kind);
    if (!existing || limit.remainingPercent < existing.remainingPercent) byWindow.set(kind, limit);
  };
  add(primary, "primary");
  add(secondary, "secondary");
  if (byWindow.size === 0) return null;
  const limits: RawLimit[] = [];
  const five = byWindow.get("5h");
  const week = byWindow.get("weekly");
  if (five) limits.push(five);
  if (week) limits.push(week);
  return { limits };
}

/** Parses the result object of `account/rateLimits/read`. */
export function parseCodexRpcResult(result: unknown, observedAtMs: number): Reading {
  const source = "codex app-server";
  const root = asRecord(result);
  if (!root) return unavailable("Codex returned no limits", source);
  const observedAtSec = Math.floor(observedAtMs / 1000);
  let selected: SnapshotLimits | null = null;

  const byId = asRecord(root.rateLimitsByLimitId ?? root.rate_limits_by_limit_id);
  if (byId) {
    for (const [key, snap] of Object.entries(byId)) {
      if (key.toLowerCase() === "codex") {
        selected = snapshotLimits(snap, observedAtSec);
        if (selected) break;
      }
    }
  }
  if (!selected) {
    const single = root.rateLimits ?? root.rate_limits;
    if (single !== undefined) selected = snapshotLimits(single, observedAtSec);
  }
  if (!selected && byId) {
    for (const key of Object.keys(byId).sort()) {
      const parsed = snapshotLimits(byId[key], observedAtSec);
      if (parsed) {
        selected = parsed;
        break;
      }
    }
  }
  if (!selected) return unavailable("Codex returned no limits", source);
  const group: RawGroup = { name: "Codex CLI", limits: selected.limits };
  return { status: "ok", source, measuredAt: observedAtMs, groups: [group] };
}

function isAuthError(lower: string): boolean {
  return (
    lower.includes("sign in") ||
    lower.includes("signed in") ||
    lower.includes("log in") ||
    lower.includes("logged in") ||
    lower.includes("authentication required") ||
    lower.includes("not authenticated") ||
    lower.includes("unauthenticated") ||
    lower.includes("unauthorized") ||
    lower.includes("login required")
  );
}

function isTooOldError(lower: string): boolean {
  return (
    lower.includes("unrecognized subcommand") ||
    lower.includes("unknown subcommand") ||
    lower.includes("unknown command") ||
    lower.includes("invalid subcommand") ||
    lower.includes("flag provided but not defined") ||
    lower.includes("unknown flag") ||
    lower.includes("unexpected argument") ||
    lower.includes("unrecognized option")
  );
}

function classifyRpcError(code: number, message: string): string {
  const lower = message.toLowerCase();
  if (code === -32601 || lower.includes("method not found") || lower.includes("unknown method") || lower.includes("unsupported method")) {
    return "Codex CLI is too old";
  }
  if (isAuthError(lower)) return "Codex CLI is not signed in";
  return "Codex CLI failed";
}

function classifyProcessError(stderr: string): string {
  const lower = stderr.toLowerCase();
  if (isTooOldError(lower)) return "Codex CLI is too old";
  if (isAuthError(lower)) return "Codex CLI is not signed in";
  return "Codex CLI failed";
}

type RpcOutcome =
  | { kind: "result"; result: unknown }
  | { kind: "error"; reason: string };

function queryCodexRpc(executable: string, options: SourceOptions): Promise<RpcOutcome> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const spec = commandSpec(executable, ["app-server"], platform, env);
  const timeoutMs = Math.min(options.timeoutMs, RPC_TIMEOUT_MS);

  return new Promise<RpcOutcome>((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(spec.file, spec.args, {
        env: childEnv(env, executable, platform),
        cwd: os.tmpdir(),
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      reject(new ProcError(code === "ENOENT" ? "not_found" : "spawn", "could not start Codex CLI"));
      return;
    }

    let settled = false;
    let stage = 1;
    let buffer = "";
    let totalOut = 0;
    let errLength = 0;
    const errChunks: Buffer[] = [];

    const finish = (action: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.stdin?.destroy();
      } catch {
        // ignore
      }
      killProcessTree(child);
      action();
    };

    const timer = setTimeout(() => {
      finish(() => reject(new ProcError("timeout", "Codex CLI timed out")));
    }, timeoutMs);

    child.stdin?.on("error", () => {
      // A closed pipe is reported by the exit path.
    });

    const send = (payload: unknown): void => {
      try {
        child.stdin?.write(JSON.stringify(payload) + "\n");
      } catch {
        finish(() => reject(new ProcError("io", "could not write to Codex CLI")));
      }
    };

    const handleLine = (line: string): void => {
      if (settled) return;
      const trimmed = line.trim();
      if (trimmed === "") return;
      let msg: unknown;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      const obj = asRecord(msg);
      if (!obj) return;
      const expected = stage === 1 ? 1 : 2;
      if (obj.id !== expected) return;
      const error = asRecord(obj.error);
      if (error) {
        const code = typeof error.code === "number" ? error.code : -1;
        const message = typeof error.message === "string" ? error.message : "";
        const reason = classifyRpcError(code, message);
        finish(() => resolve({ kind: "error", reason }));
        return;
      }
      if (!("result" in obj)) return;
      if (stage === 1) {
        stage = 2;
        send({ method: "initialized" });
        send({ id: 2, method: "account/rateLimits/read", params: null });
        return;
      }
      const result = obj.result;
      finish(() => resolve({ kind: "result", result }));
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled) return;
      totalOut += chunk.length;
      if (totalOut > MAX_OUTPUT_BYTES) {
        finish(() => reject(new ProcError("too_large", "Codex CLI output was too large")));
        return;
      }
      buffer += chunk.toString("utf8");
      let nl: number;
      while (!settled && (nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (Buffer.byteLength(line, "utf8") > MAX_RPC_LINE_BYTES) {
          finish(() => reject(new ProcError("too_large", "Codex CLI output was too large")));
          return;
        }
        handleLine(line);
      }
      if (!settled && Buffer.byteLength(buffer, "utf8") > MAX_RPC_LINE_BYTES) {
        finish(() => reject(new ProcError("too_large", "Codex CLI output was too large")));
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (settled) return;
      const remaining = MAX_STDERR_BYTES - errLength;
      if (remaining <= 0) return;
      const take = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      errChunks.push(take);
      errLength += take.length;
    });

    child.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") finish(() => reject(new ProcError("not_found", "Codex CLI was not found")));
      else finish(() => reject(new ProcError("spawn", "could not start Codex CLI")));
    });

    child.on("exit", () => {
      if (!settled) killProcessTree(child);
    });

    child.on("close", () => {
      const stderr = Buffer.concat(errChunks).toString("utf8");
      finish(() => resolve({ kind: "error", reason: classifyProcessError(stderr) }));
    });

    send({
      id: 1,
      method: "initialize",
      params: {
        clientInfo: { name: "yerminal-usage", version: VERSION },
        capabilities: { experimentalApi: false },
      },
    });
  });
}

interface RolloutEvent {
  atMs: number;
  isDefault: boolean;
  limits: RawLimit[];
}

/** Parses one rollout JSONL line into a rate-limit event, if it carries one. */
export function parseCodexRolloutLine(line: string): RolloutEvent | null {
  if (!line.includes("rate_limits") || !line.includes("token_count")) return null;
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  const envelope = asRecord(value);
  if (!envelope) return null;
  const payload = asRecord(envelope.payload);
  if (!payload || payload.type !== "token_count") return null;
  const timestamp = envelope.timestamp;
  if (typeof timestamp !== "string") return null;
  const atMs = Date.parse(timestamp);
  if (!Number.isFinite(atMs)) return null;
  const rateRaw = asRecord(payload.rate_limits);
  if (!rateRaw) return null;

  const limitId = typeof rateRaw.limit_id === "string" ? rateRaw.limit_id : undefined;
  const isDefault = limitId === undefined || limitId.toLowerCase() === "codex";
  const observedAtSec = Math.floor(atMs / 1000);
  const primary = parseCodexWindow(rateRaw.primary, FIVE_HOUR_MINUTES, observedAtSec);
  const secondary = parseCodexWindow(rateRaw.secondary, WEEK_MINUTES, observedAtSec);
  const snapshot = snapshotLimits(rateRaw, observedAtSec);
  void primary;
  void secondary;
  if (!snapshot) return null;
  return { atMs, isDefault, limits: snapshot.limits };
}

function scanRolloutFile(file: string): RolloutEvent | null {
  const tail = readTailBounded(file, TAIL_CHUNK_MAX);
  if (tail.kind !== "ok") return null;
  const text = tail.data.toString("utf8");
  const lines = text.split("\n");
  let fallback: RolloutEvent | null = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line === "" || !line.includes("rate_limits")) continue;
    const event = parseCodexRolloutLine(line);
    if (!event) continue;
    if (event.isDefault) return event;
    if (!fallback) fallback = event;
  }
  return fallback;
}

function collectRolloutFiles(dir: string, depth: number, out: { file: string; mtimeMs: number }[]): void {
  if (depth > 8) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectRolloutFiles(full, depth + 1, out);
      continue;
    }
    if (!entry.isFile()) continue;
    if (!entry.name.startsWith("rollout-") || !entry.name.endsWith(".jsonl")) continue;
    try {
      const stat = fs.statSync(full);
      out.push({ file: full, mtimeMs: stat.mtimeMs });
    } catch {
      // skip unreadable entries
    }
  }
}

/** Finds the newest rate-limit reading in recent Codex rollout logs. */
export function readCodexRolloutFallback(options: SourceOptions): Reading {
  const source = "codex rollout log";
  const home = codexHome(options);
  const candidates: { file: string; mtimeMs: number }[] = [];
  collectRolloutFiles(path.join(home, "sessions"), 0, candidates);
  collectRolloutFiles(path.join(home, "archived_sessions"), 0, candidates);
  if (candidates.length === 0) return unavailable("no recent Codex rollout log with limits", source);
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const newest = candidates.slice(0, 3);

  let best: RolloutEvent | null = null;
  for (const candidate of newest) {
    const event = scanRolloutFile(candidate.file);
    if (!event) continue;
    if (
      !best ||
      Number(event.isDefault) > Number(best.isDefault) ||
      (event.isDefault === best.isDefault && event.atMs > best.atMs)
    ) {
      best = event;
    }
  }
  if (!best) return unavailable("no recent Codex rollout log with limits", source);
  const group: RawGroup = { name: "Codex CLI", limits: best.limits };
  return { status: "ok", source, measuredAt: best.atMs, groups: [group] };
}

function procReason(err: unknown): string {
  if (err instanceof ProcError) {
    switch (err.kind) {
      case "not_found":
        return "Codex CLI not found";
      case "timeout":
        return "Codex CLI timed out";
      case "too_large":
        return "Codex CLI output was too large";
      default:
        return "Codex CLI could not be started";
    }
  }
  return "Codex CLI failed";
}

export async function readCodex(options: SourceOptions): Promise<Reading> {
  let primaryReason = "Codex CLI not found";
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = options.home ?? "";
  const executable = resolveExecutable("codex", { platform, env, home });
  if (executable) {
    try {
      const outcome = await queryCodexRpc(executable, options);
      if (outcome.kind === "result") {
        const reading = parseCodexRpcResult(outcome.result, options.now());
        if (reading.status === "ok") return reading;
        primaryReason = reading.reason ?? "Codex returned no limits";
      } else {
        primaryReason = outcome.reason;
      }
    } catch (err) {
      primaryReason = procReason(err);
    }
  }

  const fallback = readCodexRolloutFallback(options);
  if (fallback.status === "ok") return fallback;
  const fallbackReason = fallback.reason ?? "no recent Codex rollout log with limits";
  return unavailable(
    fallbackReason === "no recent Codex rollout log with limits" ? primaryReason : `${primaryReason}; ${fallbackReason}`,
    "none",
  );
}
