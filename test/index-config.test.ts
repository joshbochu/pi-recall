import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadParseOptions } from "../src/index-config.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function configFile(content: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "pi-recall-config-"));
  roots.push(root);
  const path = join(root, "config.json");
  await writeFile(path, content);
  return path;
}

describe("loadParseOptions", () => {
  it("indexes tools with 3,000-character results when there is no config", async () => {
    expect(await loadParseOptions(join(tmpdir(), "pi-recall-missing", "config.json"))).toEqual({
      indexTools: true,
      maxToolResultChars: 3_000,
    });
  });

  it("reads toolIndex next to autoTags and bounds the result length", async () => {
    const path = await configFile(JSON.stringify({ autoTags: { minimum: 3 }, toolIndex: { enabled: false, maxResultChars: 10 } }));
    expect(await loadParseOptions(path)).toEqual({ indexTools: false, maxToolResultChars: 200 });
  });

  it("reports a config file that isn't JSON", async () => {
    await expect(loadParseOptions(await configFile("{"))).rejects.toThrow("Unable to read Recall config");
  });
});
