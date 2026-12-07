import { readFile } from "node:fs/promises";
import { DEFAULT_PARSE_OPTIONS } from "./session-parser.js";
import type { SessionParseOptions } from "./types.js";

const MIN_RESULT_CHARS = 200;
const MAX_RESULT_CHARS = 50_000;

/**
 * Read the `toolIndex` section of Recall's config.json:
 * `{ "toolIndex": { "enabled": true, "maxResultChars": 3000 } }`.
 * Read when Recall opens its index, so a change applies after /reload or a
 * restart, and then rebuilds the index.
 */
export async function loadParseOptions(path: string): Promise<SessionParseOptions> {
  let parsed: { toolIndex?: { enabled?: unknown; maxResultChars?: unknown } };
  try {
    parsed = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ...DEFAULT_PARSE_OPTIONS };
    throw new Error(`Unable to read Recall config at ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const section = parsed?.toolIndex;
  const enabled = typeof section?.enabled === "boolean" ? section.enabled : DEFAULT_PARSE_OPTIONS.indexTools;
  const maxResultChars =
    typeof section?.maxResultChars === "number" && Number.isInteger(section.maxResultChars)
      ? Math.max(MIN_RESULT_CHARS, Math.min(MAX_RESULT_CHARS, section.maxResultChars))
      : DEFAULT_PARSE_OPTIONS.maxToolResultChars;
  return { indexTools: enabled, maxToolResultChars: maxResultChars };
}
