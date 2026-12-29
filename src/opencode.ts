// OpenCode exposes no rate-limit reading, so it is always unavailable.

import type { Reading } from "./types.js";
import { unavailable } from "./types.js";

export function readOpencode(): Reading {
  return unavailable("OpenCode does not expose rate limits", "none");
}
