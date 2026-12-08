import { appendFile, chmod, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { formatSearchResults } from "../src/format.js";
import { RecallIndex, toNativeSession, toNativeTagInput } from "../src/recall-index.js";
import { CONVERSATION_ONLY } from "../src/session-parser.js";

const temporaryRoots: string[] = [];

function sessionContent(
  id: string,
  cwd: string,
  messages: Array<{ role: "user" | "assistant"; content: string }>,
  name?: string,
): string {
  const timestamp = "2026-01-02T03:04:05.000Z";
  const entries: unknown[] = [{ type: "session", version: 3, id, timestamp, cwd }];
  let parentId: string | null = null;
  for (let index = 0; index < messages.length; index++) {
    const item = messages[index]!;
    const entryId = `${index.toString(16).padStart(8, "0")}`;
    entries.push({
      type: "message",
      id: entryId,
      parentId,
      timestamp,
      message: { role: item.role, content: item.content, timestamp: Date.parse(timestamp) + index },
    });
    parentId = entryId;
  }
  if (name) {
    entries.push({ type: "session_info", id: "ffffffff", parentId, timestamp, name });
  }
  return `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}

async function createFixture(): Promise<{
  root: string;
  agentDir: string;
  firstPath: string;
  secondPath: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "pi-recall-test-"));
  temporaryRoots.push(root);
  const agentDir = join(root, "agent");
  const firstDir = join(agentDir, "sessions", "--work-app--");
  const secondDir = join(agentDir, "sessions", "--other--");
  await Promise.all([mkdir(firstDir, { recursive: true }), mkdir(secondDir, { recursive: true })]);
  const firstPath = join(firstDir, "first.jsonl");
  const secondPath = join(secondDir, "second.jsonl");
  await Promise.all([
    writeFile(
      firstPath,
      sessionContent(
        "session-first",
        "/work/app",
        [
          { role: "user", content: "Deploy the staging application" },
          { role: "assistant", content: "The staging deploy completed successfully" },
        ],
        "Staging release",
      ),
    ),
    writeFile(
      secondPath,
      sessionContent("session-second", "/other", [
        { role: "user", content: "Investigate the database migration" },
        { role: "assistant", content: "The migration needs a rollback guard" },
      ]),
    ),
  ]);
  return { root, agentDir, firstPath, secondPath };
}

/** A session where the answer is only in a tool result. */
function toolSessionContent(id: string): string {
  const timestamp = "2026-01-02T03:04:05.000Z";
  const at = Date.parse(timestamp);
  const entries: unknown[] = [
    { type: "session", version: 3, id, timestamp, cwd: "/work/app" },
    { type: "message", id: "u0", parentId: null, timestamp, message: { role: "user", content: "Run the specs", timestamp: at } },
    {
      type: "message",
      id: "a0",
      parentId: "u0",
      timestamp,
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Running them." },
          { type: "toolCall", id: "call0", name: "bash", arguments: { command: "bin/rspec" } },
        ],
        timestamp: at + 1,
      },
    },
    {
      type: "message",
      id: "r0",
      parentId: "a0",
      timestamp,
      message: {
        role: "toolResult",
        toolCallId: "call0",
        toolName: "bash",
        content: [{ type: "text", text: "KeyError: key not found: APP_ROLE" }],
        isError: true,
        timestamp: at + 2,
      },
    },
    {
      type: "message",
      id: "a1",
      parentId: "r0",
      timestamp,
      message: { role: "assistant", content: [{ type: "text", text: "Loading direnv fixed it." }], timestamp: at + 3 },
    },
  ];
  return `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("native input conversion", () => {
  const fractional = 1_780_966_757_402.787;

  it("squares off timestamps that the native i64 fields would reject", () => {
    const session = {
      id: "session-first",
      path: "/sessions/first.jsonl",
      cwd: "/work/app",
      created: fractional,
      modified: fractional,
      messageCount: 1,
      documentCount: 1,
      firstMessage: "hello",
    };
    const native = toNativeSession(
      {
        summary: session,
        documents: [
          {
            id: "doc",
            sessionId: session.id,
            sessionPath: session.path,
            sessionName: "",
            cwd: session.cwd,
            role: "user" as const,
            content: "hello",
            timestamp: fractional,
            entryId: "entry",
            messageIndex: 0,
          },
        ],
      },
      [],
    );
    expect(native.timestamp).toBe(1_780_966_757_402);
    expect(native.messages[0]!.timestamp).toBe(1_780_966_757_402);

    // Tag documents take their timestamp from a cached summary, which may predate
    // the parser truncation.
    expect(toNativeTagInput(session, ["codebase"]).timestamp).toBe(1_780_966_757_402);
    expect(toNativeTagInput({ ...session, modified: Number.NaN }, []).timestamp).toBe(0);
  });
});

describe("RecallIndex", () => {
  it("indexes, ranks, filters, updates, persists, and removes sessions", async () => {
    const fixture = await createFixture();
    const cacheFile = join(fixture.root, "cache", "index.json");
    const index = await RecallIndex.open({ agentDir: fixture.agentDir, cacheFile, concurrency: 2 });

    const firstSync = await index.sync();
    expect(firstSync).toMatchObject({ discovered: 2, indexed: 2, removed: 0, failed: [] });
    expect(index.sessionCount).toBe(2);
    expect(index.documentCount).toBe(4);
    expect(index.countSessions()).toBe(2);
    expect(index.countSessions({ scope: "current", cwd: "/work/app" })).toBe(1);
    expect(index.countSessions({ scope: "current", cwd: "/missing" })).toBe(0);

    const staging = index.search("deploy staging", { scope: "all" });
    expect(staging).toHaveLength(1);
    expect(staging[0]!.session.id).toBe("session-first");
    expect(staging[0]!.matches[0]!.snippet).toContain("staging");

    const currentOnly = index.search("migration", { scope: "current", cwd: "/work/app" });
    expect(currentOnly).toEqual([]);
    expect(index.list({ scope: "current", cwd: "/work/app" })).toHaveLength(1);

    // Recall/Tantivy's default query parser uses OR semantics for plain terms.
    expect(index.search("deploy migration", { scope: "all" }).map((result) => result.session.id).sort()).toEqual([
      "session-first",
      "session-second",
    ]);

    // Recall indexes content only: session names and paths are stored metadata, not search fields.
    expect(index.search("release", { scope: "all" })).toEqual([]);

    // Recall does not enable fuzzy edit-distance matching in Tantivy's query parser.
    expect(index.search("deploi", { scope: "all" })).toEqual([]);

    const reloaded = await RecallIndex.open({ agentDir: fixture.agentDir, cacheFile });
    expect(reloaded.sessionCount).toBe(2);
    expect(reloaded.documentCount).toBe(4);
    expect(reloaded.search("rollback guard")[0]!.session.id).toBe("session-second");

    await appendFile(
      fixture.firstPath,
      `${JSON.stringify({
        type: "message",
        id: "aaaaaaaa",
        parentId: "ffffffff",
        timestamp: "2026-01-02T04:00:00.000Z",
        message: {
          role: "user",
          content: "The canary used a feature semaphore",
          timestamp: Date.parse("2026-01-02T04:00:00.000Z"),
        },
      })}\n`,
    );
    const update = await reloaded.sync();
    expect(update.indexed).toBe(1);
    expect(reloaded.documentCount).toBe(5);
    expect(reloaded.search("feature semaphore")[0]!.session.id).toBe("session-first");

    await unlink(fixture.secondPath);
    const removal = await reloaded.sync();
    expect(removal.removed).toBe(1);
    expect(reloaded.sessionCount).toBe(1);
    expect(reloaded.search("database migration")).toEqual([]);
  });

  it("prefix-matches the token being typed, only when asked", async () => {
    const fixture = await createFixture();
    const index = await RecallIndex.open({
      agentDir: fixture.agentDir,
      cacheFile: join(fixture.root, "prefix.json"),
      indexDir: join(fixture.root, "cache", "tantivy-prefix"),
    });
    await index.sync();
    const ids = (query: string, prefixLastToken = false) =>
      index.search(query, { scope: "all", prefixLastToken }).map((result) => result.session.id);

    // Lexical search alone finds nothing until the word is complete.
    expect(ids("stagin")).toEqual([]);
    expect(ids("stagin", true)).toEqual(["session-first"]);
    expect(ids("migratio", true)).toEqual(["session-second"]);
    expect(ids("deploy stagin", true)).toEqual(["session-first"]);

    // A trailing space means the user finished that token: no prefix expansion.
    expect(ids("stagin ", true)).toEqual([]);
    // Single characters are too broad to expand.
    expect(ids("s", true)).toEqual([]);
    // Whole-word matches still outrank prefix-only matches.
    expect(ids("migration deplo", true)).toEqual(["session-second", "session-first"]);

    await index.addManualTags("session-first", ["codebase"]);
    expect(ids("codeba", true)).toEqual(["session-first"]);
    // A trailing hashtag is an exact filter, never a prefix.
    expect(ids("#codeba", true)).toEqual([]);
  });

  // Unreadable-file behavior cannot be provoked as root, which can read anything.
  it.skipIf(process.getuid?.() === 0)("reports unreadable session files instead of dropping them silently", async () => {
    const fixture = await createFixture();
    const brokenPath = join(fixture.agentDir, "sessions", "--work-app--", "broken.jsonl");
    await writeFile(brokenPath, sessionContent("session-broken", "/work/app", []));
    await chmod(brokenPath, 0o000);
    const index = await RecallIndex.open({
      agentDir: fixture.agentDir,
      cacheFile: join(fixture.root, "failed.json"),
      indexDir: join(fixture.root, "cache", "tantivy-failed"),
    });

    const result = await index.sync();
    expect(result.discovered).toBe(3);
    expect(result.indexed).toBe(2);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]!.path).toContain("broken.jsonl");
    expect(result.failed[0]!.error).toBeTruthy();
    // The readable sessions are still searchable.
    expect(index.search("deploy staging", { scope: "all" })).toHaveLength(1);
    await chmod(brokenPath, 0o600);
  });

  it("resolves and reads sessions by a unique ID prefix", async () => {
    const fixture = await createFixture();
    const index = await RecallIndex.open({ agentDir: fixture.agentDir, cacheFile: join(fixture.root, "index.json") });
    await index.sync();

    const parsed = await index.readSession("session-f");
    expect(parsed.summary.id).toBe("session-first");
    expect(parsed.documents.map((document) => document.content)).toContain("Deploy the staging application");
  });

  it("matches Recall's phrase boost and matched-message recency behavior", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-recall-parity-test-"));
    temporaryRoots.push(root);
    const agentDir = join(root, "agent");
    const sessionsDir = join(agentDir, "sessions", "--parity--");
    await mkdir(sessionsDir, { recursive: true });
    await Promise.all([
      writeFile(
        join(sessionsDir, "exact.jsonl"),
        sessionContent("exact-phrase", "/parity", [{ role: "user", content: "neural search pipeline" }]),
      ),
      writeFile(
        join(sessionsDir, "separate.jsonl"),
        sessionContent("separate-terms", "/parity", [
          { role: "user", content: "neural indexing with a separate search pipeline" },
        ]),
      ),
      writeFile(
        join(sessionsDir, "recency.jsonl"),
        sessionContent("message-recency", "/parity", [
          { role: "user", content: "needle" },
          { role: "assistant", content: "needle" },
        ]),
      ),
    ]);

    const index = await RecallIndex.open({ agentDir, cacheFile: join(root, "state.json") });
    await index.sync();

    const phraseResults = index.search("neural search", { scope: "all" });
    expect(phraseResults.map((result) => result.session.id)).toEqual(["exact-phrase", "separate-terms"]);

    const recencyResult = index.search("needle", { scope: "all" })[0]!;
    expect(recencyResult.session.id).toBe("message-recency");
    expect(recencyResult.matches[0]).toMatchObject({ entryId: "00000001", messageIndex: 1 });
  });

  it("persists tags, boosts ordinary tag matches, and applies exact hashtag filters", async () => {
    const fixture = await createFixture();
    const cacheFile = join(fixture.root, "cache", "tag-index.json");
    const tagFile = join(fixture.root, "data", "tags.json");
    const indexDir = join(fixture.root, "cache", "tantivy-tags");
    const index = await RecallIndex.open({ agentDir: fixture.agentDir, cacheFile, tagFile, indexDir });
    await index.sync();

    await index.addManualTags("session-first", ["codebase", "Rust"]);
    await index.addManualTags("session-second", ["database"]);
    expect(index.documentCount).toBe(6);
    expect(index.getTags("session-first").manualTags).toEqual(["codebase", "rust"]);

    const ordinary = index.search("codebase", { scope: "all" });
    expect(ordinary[0]).toMatchObject({ session: { id: "session-first" }, tags: ["codebase", "rust"] });
    expect(ordinary[0]!.matches[0]!.role).toBe("tag");

    expect(index.search("#codebase", { scope: "all" }).map((result) => result.session.id)).toEqual([
      "session-first",
    ]);
    expect(index.search("deploy #codebase", { scope: "all" }).map((result) => result.session.id)).toEqual([
      "session-first",
    ]);
    expect(index.search("migration #codebase", { scope: "all" })).toEqual([]);
    expect(index.search("#codebase #rust", { scope: "all" })).toHaveLength(1);
    expect(index.search("#codebase #database", { scope: "all" })).toEqual([]);

    const reloaded = await RecallIndex.open({ agentDir: fixture.agentDir, cacheFile, tagFile, indexDir });
    expect(reloaded.documentCount).toBe(6);
    expect(reloaded.search("rust", { scope: "all" })[0]!.session.id).toBe("session-first");

    await reloaded.removeTags("session-first", ["rust"]);
    await reloaded.setAutoTags("session-first", ["rust", "search"]);
    expect(reloaded.getTags("session-first")).toMatchObject({
      manualTags: ["codebase"],
      autoTags: ["search"],
      suppressedTags: ["rust"],
    });
    expect(reloaded.search("#rust", { scope: "all" })).toEqual([]);
    expect(reloaded.search("#search", { scope: "all" })).toHaveLength(1);
  });

  describe("tool documents", () => {
    async function toolFixture(): Promise<{ root: string; agentDir: string; cacheFile: string; indexDir: string }> {
      const fixture = await createFixture();
      await writeFile(join(fixture.agentDir, "sessions", "--work-app--", "tools.jsonl"), toolSessionContent("session-tools"));
      return {
        root: fixture.root,
        agentDir: fixture.agentDir,
        cacheFile: join(fixture.root, "cache", "state.json"),
        indexDir: join(fixture.root, "cache", "tantivy"),
      };
    }

    it("finds text that only a tool result holds, as a tool match", async () => {
      const paths = await toolFixture();
      const index = await RecallIndex.open(paths);
      await index.sync();
      // 2 + 2 conversation documents in the plain fixtures, 3 conversation + 1 tool document here.
      expect(index.documentCount).toBe(8);

      const [hit] = index.search("APP_ROLE", { scope: "all" });
      // The summary counts the conversation as plain read shows it: the two assistant messages are one.
      expect(hit).toMatchObject({ session: { id: "session-tools", messageCount: 2, documentCount: 4 } });
      // The tool document shares the conversation index of the assistant message before it.
      expect(hit!.matches[0]).toMatchObject({ role: "tool", entryId: "r0", messageIndex: 1 });
      expect(formatSearchResults("APP_ROLE", [hit!])).toContain(
        '{"action": "read", "session": "session-tools", "entry": "r0"}',
      );

      const reopened = await RecallIndex.open(paths);
      expect(reopened.documentCount).toBe(8);
      expect((await reopened.sync()).indexed).toBe(0);
    });

    it("shows the conversation match for a session when it scores close to its best tool match", async () => {
      const paths = await toolFixture();
      await writeFile(
        join(paths.agentDir, "sessions", "--other--", "discussed.jsonl"),
        // The tool output mentions APP_ROLE three times, so it outscores the assistant's one mention.
        toolSessionContent("session-discussed")
          .replace('"command":"bin/rspec"', '"command":"echo APP_ROLE"')
          .replace("key not found: APP_ROLE", "key not found: APP_ROLE\\nretry: APP_ROLE")
          .replace("Loading direnv fixed it.", "The KeyError for APP_ROLE went away after loading direnv."),
      );
      const index = await RecallIndex.open(paths);
      await index.sync();

      const results = index.search("APP_ROLE", { scope: "all" });
      const shown = Object.fromEntries(results.map((result) => [result.session.id, result.matches[0]!]));
      expect(shown["session-discussed"]).toMatchObject({ role: "assistant", entryId: "a1" });
      // Where only the tool output matches, it is still shown.
      expect(shown["session-tools"]).toMatchObject({ role: "tool", entryId: "r0" });
    });

    it("searches query syntax characters as plain text", async () => {
      const paths = await toolFixture();
      const index = await RecallIndex.open(paths);
      await index.sync();
      const ids = (query: string) => index.search(query, { scope: "all" }).map((result) => result.session.id);

      for (const query of ["KeyError: APP_ROLE", "Foo::APP_ROLE", "error:check APP_ROLE", "bin/rspec --auto", 'unbalanced "APP_ROLE', "APP_ROLE <> (x", "${APP_ROLE:-dev}", "(-APP_ROLE)", "NOT APP_ROLE", "APP_ROLE AND nothingmatches"]) {
        expect(ids(query)).toContain("session-tools");
      }
      // A leading "-" is part of a flag, not an exclusion.
      expect(ids("-APP_ROLE")).toContain("session-tools");
      // Balanced quotes still mark a phrase.
      expect(ids('"key not found"')).toEqual(["session-tools"]);
    });

    it("indexes tool output cut inside an emoji, or holding a lone surrogate", async () => {
      const paths = await toolFixture();
      // The 3,000-character cut lands between the emoji's two UTF-16 halves.
      const content = toolSessionContent("session-emoji")
        .replace("KeyError: key not found: APP_ROLE", `surrogate \\ud83d lone ${"x".repeat(2_981)}😀 tail`);
      await writeFile(join(paths.agentDir, "sessions", "--other--", "emoji.jsonl"), content);
      const index = await RecallIndex.open({ ...paths, parseOptions: { indexTools: true, maxToolResultChars: 3_000 } });
      const result = await index.sync();
      expect(result.failed).toEqual([]);
      expect(index.search("surrogate", { scope: "all" })[0]!.session.id).toBe("session-emoji");
    });

    it("reparses everything when the state file is from the version before tool documents", async () => {
      const paths = await toolFixture();
      // Build what the previous version left behind: a conversation-only index and v3 state.
      const old = await RecallIndex.open({ ...paths, parseOptions: CONVERSATION_ONLY });
      await old.sync();
      const state = JSON.parse(await readFile(paths.cacheFile, "utf8"));
      delete state.parseOptions;
      state.version = 3;
      for (const [, file] of state.files) delete file.summary.documentCount;
      await writeFile(paths.cacheFile, JSON.stringify(state));

      const index = await RecallIndex.open(paths);
      expect(index.sessionCount).toBe(0);
      expect((await index.sync()).indexed).toBe(3);
      expect(index.documentCount).toBe(8);
      expect(index.search("APP_ROLE", { scope: "all" })[0]!.session.id).toBe("session-tools");
    });

    it("rebuilds when the tool indexing options change", async () => {
      const paths = await toolFixture();
      const off = await RecallIndex.open({ ...paths, parseOptions: CONVERSATION_ONLY });
      await off.sync();
      // With no tool document between them, the two assistant messages are one document.
      expect(off.documentCount).toBe(6);

      const on = await RecallIndex.open(paths);
      expect((await on.sync()).indexed).toBe(3);
      expect(on.documentCount).toBe(8);

      const shorter = await RecallIndex.open({ ...paths, parseOptions: { indexTools: true, maxToolResultChars: 500 } });
      expect((await shorter.sync()).indexed).toBe(3);

      // State written by an older parser, with the same options, is reparsed too.
      const state = JSON.parse(await readFile(paths.cacheFile, "utf8"));
      state.parseOptions = state.parseOptions.replace(/"parser":\d+/u, '"parser":1');
      await writeFile(paths.cacheFile, JSON.stringify(state));
      const reopened = await RecallIndex.open({ ...paths, parseOptions: { indexTools: true, maxToolResultChars: 500 } });
      expect((await reopened.sync()).indexed).toBe(3);
    });

    it("reads around an entry with tool documents, and reads the latest messages as before without one", async () => {
      const paths = await toolFixture();
      const index = await RecallIndex.open(paths);
      await index.sync();

      const full = await index.readSession("session-tools", { includeTools: true });
      expect(full.documents.map((document) => document.entryId)).toEqual(["u0", "a0", "r0", "a1"]);
      // Without an entry, read keeps its conversation-only output.
      const conversation = await index.readSession("session-tools");
      expect(conversation.documents.map((document) => [document.role, document.entryId])).toEqual([
        ["user", "u0"],
        ["assistant", "a1"],
      ]);
    });
  });
});
