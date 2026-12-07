import { describe, expect, it } from "vitest";
import { CONVERSATION_ONLY, parseSessionContent } from "../src/session-parser.js";

function jsonl(entries: unknown[]): string {
  return entries.map((entry) => JSON.stringify(entry)).join("\n");
}

describe("parseSessionContent", () => {
  it("extracts Pi metadata, user/assistant text and tool calls with their results", () => {
    const content = jsonl([
      {
        type: "session",
        version: 3,
        id: "session-123",
        timestamp: "2026-01-02T03:04:05.000Z",
        cwd: "/work/app",
        parentSession: "/work/parent.jsonl",
      },
      {
        type: "message",
        id: "user0001",
        parentId: null,
        timestamp: "2026-01-02T03:04:06.000Z",
        message: { role: "user", content: "Deploy the staging app", timestamp: 1_767_322_646_000 },
      },
      {
        type: "message",
        id: "asst0001",
        parentId: "user0001",
        timestamp: "2026-01-02T03:04:07.000Z",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "internal" },
            { type: "text", text: "I deployed it." },
            { type: "toolCall", id: "call", name: "bash", arguments: {} },
          ],
          timestamp: 1_767_322_647_000,
          provider: "test",
          model: "test",
          api: "test",
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "stop",
        },
      },
      {
        type: "message",
        id: "tool0001",
        parentId: "asst0001",
        timestamp: "2026-01-02T03:04:08.000Z",
        message: {
          role: "toolResult",
          toolCallId: "call",
          toolName: "bash",
          content: [{ type: "text", text: "noisy tool output" }],
          isError: false,
          timestamp: 1_767_322_648_000,
        },
      },
      {
        type: "session_info",
        id: "info0001",
        parentId: "tool0001",
        timestamp: "2026-01-02T03:04:09.000Z",
        name: "Staging deploy",
      },
    ]);

    const parsed = parseSessionContent("/sessions/session.jsonl", content, 1_800_000_000_000);

    expect(parsed.summary).toMatchObject({
      id: "session-123",
      cwd: "/work/app",
      name: "Staging deploy",
      messageCount: 2,
      documentCount: 3,
      firstMessage: "Deploy the staging app",
      parentSessionPath: "/work/parent.jsonl",
    });
    expect(parsed.documents.map((document) => [document.role, document.content])).toEqual([
      ["user", "Deploy the staging app"],
      ["assistant", "I deployed it."],
      ["tool", "bash\nnoisy tool output"],
    ]);
    // The tool document takes the result's entry and time.
    expect(parsed.documents[2]).toMatchObject({ entryId: "tool0001", timestamp: 1_767_322_648_000, messageIndex: 2 });
    expect(parsed.documents[0]!.sessionName).toBe("Staging deploy");
    expect(parsed.documents[1]!.timestamp).toBe(1_767_322_647_000);
  });

  it("skips malformed lines and falls back to path metadata", () => {
    const content = [
      "not json",
      JSON.stringify({
        type: "message",
        id: "user0001",
        parentId: null,
        timestamp: "2026-01-02T03:04:06.000Z",
        message: { role: "user", content: [{ type: "text", text: "Remember this" }] },
      }),
    ].join("\n");

    const parsed = parseSessionContent("/sessions/fallback.jsonl", content, 1234);
    expect(parsed.summary.id).toBe("fallback");
    expect(parsed.summary.modified).toBe(Date.parse("2026-01-02T03:04:06.000Z"));
    expect(parsed.documents).toHaveLength(1);
  });

  it("truncates fractional fallback timestamps for native i64 inputs", () => {
    const content = jsonl([
      {
        type: "session",
        version: 3,
        id: "fractional-mtime",
        timestamp: "invalid",
        cwd: "/work/app",
      },
      {
        type: "message",
        id: "user0001",
        parentId: null,
        timestamp: "invalid",
        message: { role: "user", content: "Remember this" },
      },
    ]);

    const parsed = parseSessionContent("/sessions/fractional.jsonl", content, 1_780_966_757_402.787);
    expect(parsed.summary.created).toBe(1_780_966_757_402);
    expect(parsed.summary.modified).toBe(1_780_966_757_402);
    expect(parsed.documents[0]!.timestamp).toBe(1_780_966_757_402);
  });

  it("joins consecutive messages from the same role like upstream Recall", () => {
    const content = jsonl([
      {
        type: "session",
        version: 3,
        id: "joined",
        timestamp: "2026-01-02T03:00:00.000Z",
        cwd: "/work/app",
      },
      {
        type: "message",
        id: "user0001",
        parentId: null,
        timestamp: "2026-01-02T03:01:00.000Z",
        message: { role: "user", content: "Part one", timestamp: 1_767_322_460_000 },
      },
      {
        type: "message",
        id: "user0002",
        parentId: "user0001",
        timestamp: "2026-01-02T03:02:00.000Z",
        message: { role: "user", content: "Part two", timestamp: 1_767_322_520_000 },
      },
    ]);

    const parsed = parseSessionContent("/sessions/joined.jsonl", content, 1234);
    expect(parsed.documents).toHaveLength(1);
    expect(parsed.documents[0]).toMatchObject({
      content: "Part one\n\nPart two",
      entryId: "user0002",
      messageIndex: 0,
      timestamp: 1_767_322_520_000,
    });
    expect(parsed.summary.modified).toBe(1_767_322_520_000);
  });

  describe("tool documents", () => {
    const usage = {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    let clock = 0;
    const header = { type: "session", version: 3, id: "tools", timestamp: "2026-01-02T03:00:00.000Z", cwd: "/work/app" };
    const user = (id: string, text: string) => ({
      type: "message",
      id,
      parentId: null,
      timestamp: "2026-01-02T03:01:00.000Z",
      message: { role: "user", content: text, timestamp: 1_000 + clock++ },
    });
    const assistant = (id: string, content: unknown[]) => ({
      type: "message",
      id,
      parentId: null,
      timestamp: "2026-01-02T03:01:00.000Z",
      message: {
        role: "assistant",
        content,
        timestamp: 1_000 + clock++,
        provider: "test",
        model: "test",
        api: "test",
        usage,
        stopReason: "toolUse",
      },
    });
    const call = (id: string, name: string, args: Record<string, unknown>) => ({ type: "toolCall", id, name, arguments: args });
    const result = (id: string, callId: string, toolName: string, text: string, isError = false) => ({
      type: "message",
      id,
      parentId: null,
      timestamp: "2026-01-02T03:01:00.000Z",
      message: {
        role: "toolResult",
        toolCallId: callId,
        toolName,
        content: [{ type: "text", text }],
        isError,
        timestamp: 1_000 + clock++,
      },
    });
    const parse = (entries: unknown[], options?: Parameters<typeof parseSessionContent>[3]) =>
      parseSessionContent("/sessions/tools.jsonl", jsonl([header, ...entries]), 1234, options);

    it("pairs each call with its own result, in call order, and never joins tool documents", () => {
      const parsed = parse([
        user("u1", "Run the specs"),
        assistant("a1", [
          { type: "text", text: "Running both." },
          call("c1", "bash", { command: "bin/rspec", timeout: 60 }),
          call("c2", "read", { path: "README.md" }),
        ]),
        // Results arrive in a different order from the calls.
        result("r2", "c2", "read", "# Readme"),
        result("r1", "c1", "bash", "KeyError: APP_ROLE", true),
        assistant("a2", [{ type: "text", text: "APP_ROLE is missing." }]),
      ]);

      expect(parsed.documents.map((document) => [document.role, document.entryId, document.content])).toEqual([
        ["user", "u1", "Run the specs"],
        ["assistant", "a1", "Running both."],
        ["tool", "r1", "bash\ncommand: bin/rspec\ntimeout: 60\nerror:\nKeyError: APP_ROLE"],
        ["tool", "r2", "read\npath: README.md\n# Readme"],
        ["assistant", "a2", "APP_ROLE is missing."],
      ]);
      expect(parsed.documents.map((document) => document.messageIndex)).toEqual([0, 1, 2, 3, 4]);
      expect(parsed.summary).toMatchObject({ messageCount: 3, documentCount: 5 });
    });

    it("cuts long tool results and long arguments", () => {
      const parsed = parse(
        [
          assistant("a1", [call("c1", "write", { path: "big.txt", content: "w".repeat(5_000) })]),
          result("r1", "c1", "write", "x".repeat(10_000)),
        ],
        { indexTools: true, maxToolResultChars: 300 },
      );
      // The call text is cut to 1,500 characters and the result to the configured 300.
      const content = parsed.documents[0]!.content;
      const callText = content.slice(0, 1_500);
      const resultText = content.slice(1_501);
      expect(callText.startsWith("write\npath: big.txt\ncontent: www")).toBe(true);
      expect(callText.endsWith("…")).toBe(true);
      expect(content[1_500]).toBe("\n");
      expect(resultText).toBe(`${"x".repeat(299)}…`);
    });

    it("keeps a recall call but not its result, which quotes other sessions", () => {
      const parsed = parse([
        assistant("a1", [call("c1", "recall", { action: "search", query: "direnv" })]),
        result("r1", "c1", "recall", "1. Some other session\n   matches: direnv allow"),
      ]);
      expect(parsed.documents.map((document) => document.content)).toEqual(["recall\naction: search\nquery: direnv"]);
    });

    it("indexes a call that never got a result at the assistant entry", () => {
      const parsed = parse([user("u1", "Go"), assistant("a1", [call("c1", "bash", { command: "sleep 999" })])]);
      expect(parsed.documents.at(-1)).toMatchObject({ role: "tool", entryId: "a1", content: "bash\ncommand: sleep 999" });
    });

    it("indexes commands the user ran with !", () => {
      const parsed = parse([
        {
          type: "message",
          id: "b1",
          parentId: null,
          timestamp: "2026-01-02T03:01:00.000Z",
          message: {
            role: "bashExecution",
            command: "git commit -m x",
            output: "error: gpg failed to sign the data\n",
            exitCode: 128,
            cancelled: false,
            truncated: false,
            timestamp: 5_000,
          },
        },
      ]);
      expect(parsed.documents).toEqual([
        expect.objectContaining({
          role: "tool",
          entryId: "b1",
          content: "bash\ncommand: git commit -m x\nerror:\nerror: gpg failed to sign the data",
        }),
      ]);
    });

    it("matches the conversation-only parse exactly when tool indexing is off", () => {
      const entries = [
        user("u1", "Run the specs"),
        assistant("a1", [{ type: "text", text: "Running." }, call("c1", "bash", { command: "bin/rspec" })]),
        result("r1", "c1", "bash", "ok"),
        assistant("a2", [{ type: "text", text: "Done." }]),
      ];
      const parsed = parse(entries, CONVERSATION_ONLY);
      // With no tool document between them, the two assistant messages are joined as before.
      expect(parsed.documents.map((document) => [document.role, document.entryId, document.content])).toEqual([
        ["user", "u1", "Run the specs"],
        ["assistant", "a2", "Running.\n\nDone."],
      ]);
      expect(parsed.summary).toMatchObject({ messageCount: 2, documentCount: 2 });
    });
  });
});
