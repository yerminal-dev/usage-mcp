#!/usr/bin/env node
// stdio MCP server. stdout carries the protocol: diagnostics go to stderr only.

import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { killAllActiveChildren } from "./process.js";
import { createServer } from "./tools.js";

let shuttingDown = false;
function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  killAllActiveChildren();
  process.exit(0);
}

process.stdin.on("end", shutdown);
process.stdin.on("close", shutdown);

async function main(): Promise<void> {
  const server = createServer();
  await server.connect(new StdioServerTransport());
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[yerminal-usage-mcp] fatal: ${message}\n`);
  process.exit(1);
});
