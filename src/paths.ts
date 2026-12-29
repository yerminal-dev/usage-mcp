// Platform-aware locations for Yerminal's data folder, Codex logs and CLI shims.
// Pure functions accept platform/env/home so Windows paths can be tested on any OS.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface PlatformOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
}

function pathFor(platform: NodeJS.Platform): typeof path.posix | typeof path.win32 {
  return platform === "win32" ? path.win32 : path.posix;
}

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value.trim() !== "" ? value : undefined;
}

/** Folder where Yerminal stores agent-usage limit files. */
export function usageDir(options: PlatformOptions = {}): string {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = options.home ?? os.homedir();
  const override = nonEmpty(env.YERMINAL_USAGE_DIR);
  if (override) return override;

  const p = pathFor(platform);
  let base: string;
  if (platform === "win32") {
    base = nonEmpty(env.APPDATA) ?? p.join(home, "AppData", "Roaming");
  } else if (platform === "darwin") {
    base = p.join(home, "Library", "Application Support");
  } else {
    base = nonEmpty(env.XDG_DATA_HOME) ?? p.join(home, ".local", "share");
  }
  return p.join(base, "dev.yerminal.workspace", "agent-usage");
}

function isAbsoluteForOs(raw: string, platform: NodeJS.Platform): boolean {
  if (platform !== "win32") return raw.startsWith("/");
  const bytes = Buffer.from(raw);
  const drive = bytes.length >= 3 && /[A-Za-z]/.test(raw[0]) && raw[1] === ":" && (raw[2] === "\\" || raw[2] === "/");
  const unc = (raw.startsWith("\\\\") || raw.startsWith("//")) && raw.length > 2 && raw[2] !== "\\" && raw[2] !== "/";
  return drive || unc;
}

export function codexHome(options: PlatformOptions = {}): string {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = options.home ?? os.homedir();
  const p = pathFor(platform);
  const configured = nonEmpty(env.CODEX_HOME);
  if (configured && isAbsoluteForOs(configured, platform)) return configured;
  return p.join(home, ".codex");
}

/** Candidate file names for a command, trying launchable Windows extensions first. */
export function candidateNames(command: string, pathext: string | undefined, windows: boolean): string[] {
  if (!windows) return [command];
  const launchable = [".com", ".exe", ".bat", ".cmd"];
  const raw = pathext && pathext.trim() !== "" ? pathext : ".COM;.EXE;.BAT;.CMD";
  const names: string[] = [];
  for (const part of raw.split(";")) {
    const lower = part.trim().toLowerCase();
    if (!launchable.includes(lower)) continue;
    const name = `${command}${lower}`;
    if (!names.includes(name)) names.push(name);
  }
  names.push(command);
  return names;
}

export function fallbackDirs(home: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  const p = pathFor(platform);
  const dirs: string[] = [];
  if (platform === "win32") {
    const appdata = nonEmpty(env.APPDATA);
    if (appdata) dirs.push(p.join(appdata, "npm"));
    if (home) {
      dirs.push(p.join(home, ".local", "bin"));
      dirs.push(p.join(home, ".gemini", "antigravity-cli", "bin"));
      dirs.push(p.join(home, ".cargo", "bin"));
      dirs.push(p.join(home, ".volta", "bin"));
    }
    const local = nonEmpty(env.LOCALAPPDATA);
    if (local) {
      dirs.push(p.join(local, "Programs"));
      dirs.push(p.join(local, "Programs", "nodejs"));
    }
    const programFiles = nonEmpty(env.ProgramFiles);
    if (programFiles) dirs.push(p.join(programFiles, "nodejs"));
    return dirs;
  }
  if (home) {
    dirs.push(p.join(home, ".local", "bin"));
    dirs.push(p.join(home, ".gemini", "antigravity-cli", "bin"));
    dirs.push(p.join(home, ".npm-global", "bin"));
    dirs.push(p.join(home, ".pnpm"));
    dirs.push(p.join(home, ".volta", "bin"));
    dirs.push(p.join(home, ".fnm", "current", "bin"));
    dirs.push(p.join(home, ".cargo", "bin"));
  }
  dirs.push("/usr/local/bin");
  dirs.push("/opt/homebrew/bin");
  return dirs;
}

export function findInDirs(
  command: string,
  dirs: string[],
  pathext: string | undefined,
  windows: boolean,
  isFile: (candidate: string) => boolean,
  join: (dir: string, name: string) => string,
): string | null {
  if (command.includes("/") || command.includes("\\")) {
    return isFile(command) ? command : null;
  }
  const names = candidateNames(command, pathext, windows);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

function existingFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/** Resolves an executable from PATH and standard user CLI folders. */
export function resolveExecutable(command: string, options: PlatformOptions = {}): string | null {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = options.home ?? os.homedir();
  const p = pathFor(platform);
  const windows = platform === "win32";
  const raw = p.normalize(command);
  if (command.includes("/") || command.includes("\\")) {
    return existingFile(raw) ? raw : null;
  }
  const delimiter = windows ? ";" : ":";
  const pathDirs = (env.PATH ?? env.Path ?? "").split(delimiter).filter((dir) => dir.trim() !== "");
  const dirs = [...pathDirs, ...fallbackDirs(home, platform, env)];
  return findInDirs(
    command,
    dirs,
    env.PATHEXT,
    windows,
    existingFile,
    (dir, name) => p.join(dir, name),
  );
}

/** Adds the executable's folder (and the current Node runtime) to a child PATH. */
export function childEnv(env: NodeJS.ProcessEnv, executable: string, platform: NodeJS.Platform): NodeJS.ProcessEnv {
  const p = pathFor(platform);
  const delimiter = platform === "win32" ? ";" : ":";
  const current = env.PATH ?? env.Path ?? "";
  const parts = [p.dirname(executable), p.dirname(process.execPath), ...current.split(delimiter)].filter(
    (part) => part.trim() !== "",
  );
  const unique: string[] = [];
  for (const part of parts) {
    if (!unique.includes(part)) unique.push(part);
  }
  return { ...env, PATH: unique.join(delimiter) };
}

function quoteWindowsArg(value: string): string {
  if (value === "") return '""';
  if (!/[\s"&|<>^()%]/.test(value)) return value;
  return `"${value.replace(/(\\*)"/g, "$1$1\\\"").replace(/(\\+)$/, "$1$1")}"`;
}

export interface CommandSpec {
  file: string;
  args: string[];
  windowsVerbatimArguments: boolean;
}

/** On Windows, `.cmd`/`.bat` shims run through cmd.exe with the same stdio. */
export function commandSpec(
  executable: string,
  args: string[],
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): CommandSpec {
  if (platform === "win32" && /\.(cmd|bat)$/i.test(executable)) {
    const comspec = nonEmpty(env.ComSpec) ?? nonEmpty(env.COMSPEC) ?? "cmd.exe";
    const line = [quoteWindowsArg(executable), ...args.map(quoteWindowsArg)].join(" ");
    // /s strips one outer pair of quotes; the whole command line needs that pair and
    // Node must pass it verbatim instead of escaping the inner quotes again.
    return {
      file: comspec,
      args: ["/d", "/s", "/c", `"${line}"`],
      windowsVerbatimArguments: true,
    };
  }
  return { file: executable, args, windowsVerbatimArguments: false };
}
