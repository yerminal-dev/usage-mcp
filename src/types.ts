// Shared internal types for limit readings. Raw readings carry unix seconds and are
// turned into the public report only when a call is answered, so an in-memory cache
// entry can turn stale as soon as its reset time passes.

export type ToolId = "claude" | "codex" | "antigravity" | "opencode";
export type WindowKind = "5h" | "weekly";

export const TOOL_IDS: readonly ToolId[] = ["claude", "codex", "antigravity", "opencode"];
export const TOOL_LABELS: Record<ToolId, string> = {
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  opencode: "OpenCode",
};

export interface RawLimit {
  window: WindowKind;
  remainingPercent: number;
  /** Unix seconds, when the source reported a reset time. */
  resetsAt?: number;
}

export interface RawGroup {
  name: string;
  models?: string[];
  limits: RawLimit[];
}

export interface Reading {
  status: "ok" | "unavailable";
  reason?: string;
  source: string;
  /** Unix milliseconds, or null when nothing was measured. */
  measuredAt: number | null;
  groups: RawGroup[];
}

export interface LimitOutput {
  window: WindowKind;
  remaining_percent: number;
  resets_at?: string;
  resets_in_seconds?: number;
}

export interface GroupOutput {
  name: string;
  models?: string[];
  limits: LimitOutput[];
  expired_windows?: WindowKind[];
}

export interface ToolOutput {
  status: "ok" | "stale" | "unavailable";
  reason?: string;
  source: string;
  measured_at: string | null;
  age_seconds: number | null;
  groups: GroupOutput[];
}

export interface UsageOutput {
  generated_at: string;
  tools: Partial<Record<ToolId, ToolOutput>>;
}

export const STALE_REASON = "reset since the last measurement";
const FIVE_HOUR_MS = 5 * 60 * 60 * 1000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export function roundOne(value: number): number {
  const rounded = Math.round(value * 10) / 10;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function windowDurationMs(window: WindowKind): number {
  return window === "5h" ? FIVE_HOUR_MS : WEEK_MS;
}

export function unavailable(reason: string, source = "none"): Reading {
  return { status: "unavailable", reason, source, measuredAt: null, groups: [] };
}

const NAME_CHARS = /^[A-Za-z0-9 .\-_()+&]+$/;

/** Strict external display-name form: short words, no addresses, paths or token-like ids. */
export function sanitizeName(name: string): string | null {
  if (name.length < 1 || name.length > 60) return null;
  if (name.trim() !== name) return null;
  if (!NAME_CHARS.test(name)) return null;
  for (const word of name.split(" ")) {
    if (word === "") continue;
    if (word.length > 24) return null;
    if (word.length >= 20 && /[A-Za-z]/.test(word) && /[0-9]/.test(word)) return null;
  }
  return name;
}

function sanitizeModelNames(models: string[] | undefined): string[] | undefined {
  if (!models) return undefined;
  const out: string[] = [];
  for (const model of models) {
    const safe = sanitizeName(model);
    if (safe && !out.includes(safe)) out.push(safe);
  }
  return out.length > 0 ? out : undefined;
}

/** Applies reset-time expiry, name validation and rounding for the public report. */
export function materialize(reading: Reading, nowMs: number): ToolOutput {
  const measuredAt = reading.measuredAt === null ? null : new Date(reading.measuredAt).toISOString();
  const ageSeconds =
    reading.measuredAt === null ? null : Math.max(0, Math.round((nowMs - reading.measuredAt) / 1000));
  if (reading.status === "unavailable") {
    return {
      status: "unavailable",
      reason: reading.reason ?? "unavailable",
      source: reading.source,
      measured_at: measuredAt,
      age_seconds: ageSeconds,
      groups: [],
    };
  }

  let hadLimits = false;
  const groups: GroupOutput[] = [];
  for (let groupIndex = 0; groupIndex < reading.groups.length; groupIndex++) {
    const group = reading.groups[groupIndex];
    const limits: LimitOutput[] = [];
    const expired: WindowKind[] = [];
    for (const limit of group.limits) {
      hadLimits = true;
      const resetMs =
        limit.resetsAt !== undefined
          ? limit.resetsAt * 1000
          : reading.measuredAt !== null
            ? reading.measuredAt + windowDurationMs(limit.window)
            : null;
      if (resetMs !== null && resetMs <= nowMs) {
        if (!expired.includes(limit.window)) expired.push(limit.window);
        continue;
      }
      const out: LimitOutput = {
        window: limit.window,
        remaining_percent: roundOne(Math.min(100, Math.max(0, limit.remainingPercent))),
      };
      if (limit.resetsAt !== undefined) {
        out.resets_at = new Date(limit.resetsAt * 1000).toISOString();
        out.resets_in_seconds = Math.max(0, Math.round((limit.resetsAt * 1000 - nowMs) / 1000));
      }
      limits.push(out);
    }
    if (limits.length > 0 || expired.length > 0) {
      const out: GroupOutput = {
        name: sanitizeName(group.name) ?? `Group ${groupIndex + 1}`,
        limits,
      };
      const models = sanitizeModelNames(group.models);
      if (models) out.models = models;
      if (expired.length > 0) out.expired_windows = expired;
      groups.push(out);
    }
  }

  const hasLive = groups.some((group) => group.limits.length > 0);
  if (!hasLive) {
    if (hadLimits) {
      return {
        status: "stale",
        reason: STALE_REASON,
        source: reading.source,
        measured_at: measuredAt,
        age_seconds: ageSeconds,
        groups: [],
      };
    }
    return {
      status: "unavailable",
      reason: "no limits were reported",
      source: reading.source,
      measured_at: measuredAt,
      age_seconds: ageSeconds,
      groups: [],
    };
  }

  return {
    status: "ok",
    source: reading.source,
    measured_at: measuredAt,
    age_seconds: ageSeconds,
    groups,
  };
}
