// Bounded child process runner: hard timeout, output caps and process-tree cleanup.

import { spawn, spawnSync, type ChildProcess, type StdioOptions } from "node:child_process";
import os from "node:os";

export const DEFAULT_TIMEOUT_MS = 15_000;
export const MAX_OUTPUT_BYTES = 1024 * 1024;
export const MAX_STDERR_BYTES = 64 * 1024;

export type ProcFailure = "not_found" | "timeout" | "too_large" | "spawn" | "io";

export class ProcError extends Error {
  readonly kind: ProcFailure;
  constructor(kind: ProcFailure, message: string) {
    super(message);
    this.name = "ProcError";
    this.kind = kind;
  }
}

export interface CommandResult {
  stdout: Buffer;
  stderr: string;
  code: number | null;
}

export interface RunOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  maxStderrBytes?: number;
  windowsVerbatimArguments?: boolean;
}

export function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 2000 });
    } catch {
      // keep going: kill the leader below
    }
    try {
      child.kill("SIGKILL");
    } catch {
      // already gone
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // group may already be gone
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // already gone
  }
}

const activeChildren = new Set<ChildProcess>();

/** Remembers a child so a stdin-close shutdown can kill its whole tree. */
export function trackChild(child: ChildProcess): void {
  activeChildren.add(child);
  const remove = () => {
    activeChildren.delete(child);
  };
  child.once("close", remove);
  child.once("error", remove);
}

/** Kills every child tree still running (called when the server shuts down). */
export function killAllActiveChildren(): void {
  const children = [...activeChildren];
  activeChildren.clear();
  for (const child of children) killProcessTree(child);
}

/** Runs one command with stdin closed and a bounded process tree. */
export function runCommand(executable: string, args: string[], options: RunOptions = {}): Promise<CommandResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOut = options.maxOutputBytes ?? MAX_OUTPUT_BYTES;
  const maxErr = options.maxStderrBytes ?? MAX_STDERR_BYTES;
  const env = options.env ?? process.env;
  const stdio: StdioOptions = ["ignore", "pipe", "pipe"];

  return new Promise<CommandResult>((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(executable, args, {
        env,
        cwd: options.cwd ?? os.tmpdir(),
        stdio,
        detached: process.platform !== "win32",
        windowsHide: true,
        windowsVerbatimArguments: options.windowsVerbatimArguments ?? false,
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      reject(new ProcError(code === "ENOENT" ? "not_found" : "spawn", "could not start the command"));
      return;
    }
    trackChild(child);

    let settled = false;
    let outLength = 0;
    let errLength = 0;
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];

    const finish = (action: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killProcessTree(child);
      action();
    };

    const timer = setTimeout(() => {
      finish(() => reject(new ProcError("timeout", "the command timed out")));
    }, timeoutMs);

    child.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") finish(() => reject(new ProcError("not_found", "the command was not found")));
      else finish(() => reject(new ProcError("spawn", "could not start the command")));
    });

    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled) return;
      outLength += chunk.length;
      if (outLength > maxOut) {
        finish(() => reject(new ProcError("too_large", "the command output was too large")));
        return;
      }
      outChunks.push(chunk);
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (settled) return;
      const remaining = maxErr - errLength;
      if (remaining <= 0) return;
      const take = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      errChunks.push(take);
      errLength += take.length;
    });

    // When the leader exits, kill any descendant still holding the pipes open so `close` can fire.
    child.on("exit", () => {
      if (!settled) killProcessTree(child);
    });

    child.on("close", (code) => {
      finish(() =>
        resolve({
          stdout: Buffer.concat(outChunks),
          stderr: Buffer.concat(errChunks).toString("utf8"),
          code,
        }),
      );
    });
  });
}
