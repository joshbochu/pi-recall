import { describe, expect, it } from "vitest";
import { formatReadAround, formatReadSession } from "../src/format.js";
import type { IndexedMessage, ParsedSession, RecallRole } from "../src/types.js";

function session(count: number): ParsedSession {
  const roles: RecallRole[] = ["user", "assistant", "tool"];
  const documents: IndexedMessage[] = Array.from({ length: count }, (_, index) => ({
    id: `/s.jsonl#e${index}`,
    sessionId: "s",
    sessionPath: "/s.jsonl",
    sessionName: "",
    cwd: "/work",
    role: roles[index % 3]!,
    content: `message ${index}`,
    timestamp: 1_767_322_646_000 + index,
    entryId: `e${index}`,
    messageIndex: index,
  }));
  return {
    summary: {
      id: "s",
      path: "/s.jsonl",
      cwd: "/work",
      created: 0,
      modified: 0,
      messageCount: count,
      documentCount: count,
      firstMessage: "message 0",
    },
    documents,
  };
}

const numbers = (output: string): number[] => [...output.matchAll(/^(\d+)\. \[/gmu)].map((match) => Number(match[1]));

describe("formatReadAround", () => {
  const entries = (output: string): string[] => [...output.matchAll(/^\[\w+ @ [^;]+; entry (\w+)/gmu)].map((match) => match[1]!);

  it("shows the entries either side of an entry in the middle, without numbers", () => {
    const output = formatReadAround(session(20), "e10", 3);
    expect(entries(output)).toEqual(["e7", "e8", "e9", "e10", "e11", "e12", "e13"]);
    expect(output).toContain("Showing 3 entries before and 3 after entry e10");
    expect(output).toContain("\n[assistant @ 2026-01-02T02:57:26.010Z; entry e10; requested]\nmessage 10");
    expect(output.match(/requested/g)).toHaveLength(1);
  });

  it("stops at the start and end of the session", () => {
    expect(entries(formatReadAround(session(20), "e0", 3))).toEqual(["e0", "e1", "e2", "e3"]);
    expect(formatReadAround(session(20), "e0", 3)).toContain("Showing 0 entries before and 3 after");
    expect(entries(formatReadAround(session(20), "e19", 3))).toEqual(["e16", "e17", "e18", "e19"]);
    expect(entries(formatReadAround(session(20), "e5", 0))).toEqual(["e5"]);
  });

  it("says when the entry isn't in the session", () => {
    expect(() => formatReadAround(session(5), "missing", 3)).toThrow(
      "Entry missing is not an indexed message in session s",
    );
  });
});

describe("formatReadSession", () => {
  it("still returns the latest messages when no entry is given", () => {
    const output = formatReadSession(session(20), 5);
    expect(numbers(output)).toEqual([16, 17, 18, 19, 20]);
    expect(output).toContain("Showing the last 5 of 20 indexed messages.");
  });
});
