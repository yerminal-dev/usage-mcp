// Short text form: one line per limit, lowest remaining first.

import { TOOL_IDS, TOOL_LABELS, type UsageOutput } from "./types.js";

export function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  if (total < 60) return `${total}s`;
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  return parts.join(" ") || "0s";
}

export function formatText(output: UsageOutput): string {
  const limitLines: { remaining: number; text: string }[] = [];
  const expiredLines: string[] = [];
  const statusLines: string[] = [];

  for (const tool of TOOL_IDS) {
    const entry = output.tools[tool];
    if (!entry) continue;
    const label = TOOL_LABELS[tool];
    const ageSuffix =
      entry.age_seconds !== null && entry.age_seconds > 10 * 60
        ? `, measured ${formatDuration(entry.age_seconds)} ago`
        : "";
    if (entry.status === "ok") {
      for (const group of entry.groups) {
        for (const limit of group.limits) {
          const reset =
            limit.resets_in_seconds !== undefined
              ? `resets in ${formatDuration(limit.resets_in_seconds)}`
              : "reset time unknown";
          limitLines.push({
            remaining: limit.remaining_percent,
            text: `${label} / ${group.name}: ${limit.window} ${limit.remaining_percent.toFixed(1)}% left, ${reset}${ageSuffix}`,
          });
        }
        for (const window of group.expired_windows ?? []) {
          expiredLines.push(`${label} / ${group.name}: ${window} reset since the last measurement${ageSuffix}`);
        }
      }
    } else {
      statusLines.push(`${label}: ${entry.status} - ${entry.reason ?? entry.status}${ageSuffix}`);
    }
  }

  limitLines.sort((a, b) => a.remaining - b.remaining);
  return [...limitLines.map((line) => line.text), ...expiredLines, ...statusLines].join("\n");
}
