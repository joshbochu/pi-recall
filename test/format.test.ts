import { describe, expect, it } from "vitest";
import { formatReadAround, formatReadSession, formatSearchResults } from "../src/format.js";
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
  it("shows the messages either side of an entry in the middle", () => {
    const output = formatReadAround(session(20), "e10", 3);
    expect(numbers(output)).toEqual([8, 9, 10, 11, 12, 13, 14]);
    expect(output).toContain("Showing messages 8-14 of 20 around entry e10");
    expect(output).toContain("11. [assistant @ 2026-01-02T02:57:26.010Z; entry e10; requested]");
    expect(output.match(/requested/g)).toHaveLength(1);
  });

  it("stops at the start and end of the session", () => {
    expect(numbers(formatReadAround(session(20), "e0", 3))).toEqual([1, 2, 3, 4]);
    expect(numbers(formatReadAround(session(20), "e19", 3))).toEqual([17, 18, 19, 20]);
    expect(numbers(formatReadAround(session(1), "e0", 3))).toEqual([1]);
    expect(numbers(formatReadAround(session(20), "e5", 0))).toEqual([6]);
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

describe("formatSearchResults", () => {
  it("adds no read hint when nothing matched", () => {
    expect(formatSearchResults("nothing", [])).toBe("No Pi sessions matched: nothing");
  });
});
