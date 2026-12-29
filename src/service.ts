// In-memory reads, a short cache and coalescing of parallel calls.

import os from "node:os";
import { readAntigravity } from "./antigravity.js";
import { readClaude, type SourceOptions } from "./claude.js";
import { readCodex } from "./codex.js";
import { readOpencode } from "./opencode.js";
import { DEFAULT_TIMEOUT_MS } from "./process.js";
import { materialize, TOOL_IDS, unavailable, type Reading, type ToolId, type ToolOutput, type UsageOutput } from "./types.js";

export interface UsageRequest {
  tools?: ToolId[];
  max_age_seconds?: number;
}

export interface ServiceOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  home?: string;
  now?: () => number;
  timeoutMs?: number;
}

interface CacheEntry {
  reading: Reading;
  fetchedAt: number;
}

const DEFAULT_MAX_AGE_SECONDS = 60;

export class UsageService {
  private readonly source: SourceOptions;
  private readonly cache = new Map<ToolId, CacheEntry>();
  private readonly inflight = new Map<ToolId, Promise<Reading>>();

  constructor(options: ServiceOptions = {}) {
    this.source = {
      env: options.env ?? process.env,
      platform: options.platform ?? process.platform,
      home: options.home ?? os.homedir(),
      now: options.now ?? Date.now,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    };
  }

  private read(tool: ToolId): Promise<Reading> {
    switch (tool) {
      case "claude":
        return Promise.resolve().then(() => readClaude(this.source));
      case "codex":
        return readCodex(this.source);
      case "antigravity":
        return readAntigravity(this.source);
      case "opencode":
        return Promise.resolve(readOpencode());
    }
  }

  private getReading(tool: ToolId, maxAgeSeconds: number): Promise<Reading> {
    const running = this.inflight.get(tool);
    if (running) return running;

    const now = this.source.now();
    if (maxAgeSeconds > 0) {
      const cached = this.cache.get(tool);
      if (cached && now - cached.fetchedAt < maxAgeSeconds * 1000) {
        return Promise.resolve(cached.reading);
      }
    }

    const task = this.read(tool)
      .catch(() => unavailable("could not read limits"))
      .then((reading) => {
        this.cache.set(tool, { reading, fetchedAt: this.source.now() });
        return reading;
      })
      .finally(() => {
        if (this.inflight.get(tool) === task) this.inflight.delete(tool);
      });
    this.inflight.set(tool, task);
    return task;
  }

  async getUsage(request: UsageRequest = {}): Promise<UsageOutput> {
    const wanted =
      request.tools && request.tools.length > 0
        ? TOOL_IDS.filter((id) => request.tools!.includes(id))
        : [...TOOL_IDS];
    const maxAge = Math.max(0, request.max_age_seconds ?? DEFAULT_MAX_AGE_SECONDS);
    const readings = await Promise.all(wanted.map((tool) => this.getReading(tool, maxAge)));
    const nowMs = this.source.now();
    const tools: Partial<Record<ToolId, ToolOutput>> = {};
    wanted.forEach((tool, index) => {
      tools[tool] = materialize(readings[index], nowMs);
    });
    return { generated_at: new Date(nowMs).toISOString(), tools };
  }
}
