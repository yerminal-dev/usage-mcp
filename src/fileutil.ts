// Small bounded file readers. Nothing here writes to disk.

import fs from "node:fs";

export type FileRead =
  | { kind: "ok"; data: Buffer }
  | { kind: "missing" }
  | { kind: "too_large" }
  | { kind: "error" };

export function readFileBounded(file: string, maxBytes: number): FileRead {
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? { kind: "missing" } : { kind: "error" };
  }
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    const chunk = Buffer.alloc(16 * 1024);
    for (;;) {
      let read = 0;
      try {
        read = fs.readSync(fd, chunk, 0, chunk.length, null);
      } catch {
        return { kind: "error" };
      }
      if (read === 0) break;
      total += read;
      if (total > maxBytes) return { kind: "too_large" };
      chunks.push(Buffer.from(chunk.subarray(0, read)));
    }
    return { kind: "ok", data: Buffer.concat(chunks) };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
  }
}

export type TailRead = { kind: "ok"; data: Buffer } | { kind: "missing" } | { kind: "error" };

/** Reads at most the last `maxBytes` bytes of a file. */
export function readTailBounded(file: string, maxBytes: number): TailRead {
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? { kind: "missing" } : { kind: "error" };
  }
  try {
    const stat = fs.fstatSync(fd);
    const size = stat.size;
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    const data = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const read = fs.readSync(fd, data, offset, length - offset, start + offset);
      if (read <= 0) break;
      offset += read;
    }
    return { kind: "ok", data: offset === length ? data : data.subarray(0, offset) };
  } catch {
    return { kind: "error" };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
  }
}
