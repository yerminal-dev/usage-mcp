// MCP tool definition for get_usage.

import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { formatText } from "./format.js";
import { UsageService, type UsageRequest } from "./service.js";
import { SERVER_NAME, VERSION } from "./version.js";

const TOOL_IDS = ["claude", "codex", "antigravity", "opencode"] as const;

const limitSchema = z.object({
  window: z.enum(["5h", "weekly"]),
  remaining_percent: z.number(),
  resets_at: z.string().optional(),
  resets_in_seconds: z.number().optional(),
});

const groupSchema = z.object({
  name: z.string(),
  models: z.array(z.string()).optional(),
  limits: z.array(limitSchema),
  expired_windows: z.array(z.enum(["5h", "weekly"])).optional(),
});

const toolUsageSchema = z.object({
  status: z.enum(["ok", "stale", "unavailable"]),
  reason: z.string().optional(),
  source: z.string(),
  measured_at: z.string().nullable(),
  age_seconds: z.number().nullable(),
  groups: z.array(groupSchema),
});

const usageSchema = z.object({
  generated_at: z.string(),
  tools: z.record(z.string(), toolUsageSchema),
});

const USAGE_DESCRIPTION = [
  "Read how much rate limit is left in local AI command line tools: Claude Code, Codex, Antigravity and OpenCode (5-hour and weekly windows).",
  "Call this before opening sub-agents or starting long work, so each sub-agent or task goes to a tool that still has limit left instead of hitting a limit midway.",
  "Read-only and local: it reads Yerminal's status-line limit files, runs the installed `agy usage --json` and `codex app-server` read-only limit reads, and reads Codex's newest rollout log. It never reads credential files, never sends prompts, and makes no network calls of its own.",
  'If `tools` is omitted all tools are read at the same time. Results are cached in memory for 60 seconds; pass `max_age_seconds: 0` to read now.',
  'Each tool includes age_seconds since its reading; text lines add "measured ... ago" when a reading is older than 10 minutes.',
  'A window whose reset time has passed is listed under expired_windows and in the text as reset since the last measurement; a tool with no live window left has status "stale" and its old percentage is not shown.',
  '"unavailable" means this tool has no limit reading (OpenCode never exposes one).',
  "Yerminal is a separate desktop workspace app, not Windows Terminal. This tool only reads the local tools' limits and does not read or change Windows Terminal.",
].join(" ");

export interface ServerOptions {
  service?: UsageService;
}

export function createServer(options: ServerOptions = {}): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: VERSION });
  const service = options.service ?? new UsageService();

  server.registerTool(
    "get_usage",
    {
      title: "Get AI tool usage limits",
      description: USAGE_DESCRIPTION,
      inputSchema: z.object({
        tools: z
          .array(z.enum(TOOL_IDS))
          .optional()
          .describe("Tools to read. Omit to read Claude Code, Codex, Antigravity and OpenCode together."),
        max_age_seconds: z
          .number()
          .min(0)
          .optional()
          .describe("Maximum age of a cached reading in seconds. Default 60; 0 reads now."),
      }),
      outputSchema: usageSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args: UsageRequest) => {
      try {
        const output = await service.getUsage(args);
        return {
          content: [{ type: "text", text: formatText(output) }],
          structuredContent: output,
        };
      } catch {
        return {
          content: [{ type: "text", text: "Could not read usage limits. Try again." }],
          isError: true,
        };
      }
    },
  );

  return server;
}
