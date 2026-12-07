import type { IndexedMessage, ParsedSession, RecallSearchResult, SessionSummary } from "./types.js";

export const DEFAULT_READ_AROUND = 3;

function iso(timestamp: number): string {
  return timestamp > 0 ? new Date(timestamp).toISOString() : "unknown";
}

function clean(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function clipped(text: string, limit: number): string {
  const normalized = clean(text);
  if (normalized.length <= limit) return normalized;
  return `${normalized.slice(0, Math.max(0, limit - 1)).trimEnd()}…`;
}

export function formatSessionSummary(session: SessionSummary): string {
  const title = session.name || session.firstMessage || "Untitled session";
  const lines = [
    `${title}`,
    `id: ${session.id}`,
    `cwd: ${session.cwd || "unknown"}`,
    `updated: ${iso(session.modified)}`,
    `messages: ${session.messageCount}`,
  ];
  if (session.tags?.length) lines.push(`tags: ${session.tags.map((tag) => `#${tag}`).join(" ")}`);
  lines.push(`path: ${session.path}`);
  return lines.join("\n");
}

export function formatSearchResults(query: string, results: RecallSearchResult[]): string {
  if (results.length === 0) return `No Pi sessions matched: ${query}`;

  const blocks = results.map((result, index) => {
    const session = formatSessionSummary(result.session);
    const matches = result.matches
      .map(
        (match) =>
          `  - ${match.role} @ ${iso(match.timestamp)} (entry ${match.entryId}): ${clipped(match.snippet, 800)}`,
      )
      .join("\n");
    return `${index + 1}. ${session.replace(/\n/g, "\n   ")}\n   matches:\n${matches || "  - metadata match"}`;
  });

  const example = results.find((result) => result.matches.some((match) => match.entryId));
  const exampleEntry = example?.matches.find((match) => match.entryId)?.entryId;
  const hint = example
    ? `\n\nTo see the messages around a match, call recall with action "read", the session id and the match's entry, for example {"action": "read", "session": "${example.session.id}", "entry": "${exampleEntry}"}.`
    : "";
  return `Pi session search: ${query}\n\n${blocks.join("\n\n")}${hint}`;
}

export function formatSessionList(sessions: SessionSummary[]): string {
  if (sessions.length === 0) return "No Pi sessions found.";
  return sessions
    .map((session, index) => `${index + 1}. ${formatSessionSummary(session).replace(/\n/g, "\n   ")}`)
    .join("\n\n");
}

function formatMessage(document: IndexedMessage, number: number): string {
  return `${number}. [${document.role} @ ${iso(document.timestamp)}; entry ${document.entryId}]\n${clipped(document.content, 4_000)}`;
}

export function formatReadSession(parsed: ParsedSession, limit: number): string {
  const documents = limit > 0 ? parsed.documents.slice(-limit) : parsed.documents;
  const omitted = parsed.documents.length - documents.length;
  const messages = documents.map((document, index) => formatMessage(document, index + 1 + omitted)).join("\n\n");
  const omission = omitted > 0 ? `\nShowing the last ${documents.length} of ${parsed.documents.length} indexed messages.\n` : "";
  return `${formatSessionSummary(parsed.summary)}\n${omission}\n${messages}`;
}

/**
 * The entries either side of one entry: user and assistant messages plus tool
 * calls with their results. They carry no numbers, because `read` without an
 * entry numbers only user and assistant messages, joined differently.
 * Throws when the entry isn't an indexed message of this session.
 */
export function formatReadAround(parsed: ParsedSession, entryId: string, around = DEFAULT_READ_AROUND): string {
  // A tool call with no result yet shares its entry with the assistant message, which comes first.
  const position = parsed.documents.findIndex((document) => document.entryId === entryId);
  if (position < 0) {
    throw new Error(
      `Entry ${entryId} is not an indexed message in session ${parsed.summary.id}. Use an entry ID from a recall search result, or read without entry for the latest messages.`,
    );
  }
  const start = Math.max(0, position - around);
  const end = Math.min(parsed.documents.length, position + around + 1);
  const entries = parsed.documents
    .slice(start, end)
    .map(
      (document, index) =>
        `[${document.role} @ ${iso(document.timestamp)}; entry ${document.entryId}${start + index === position ? "; requested" : ""}]\n${clipped(document.content, 4_000)}`,
    )
    .join("\n\n");
  const range = `Showing ${position - start} entries before and ${end - position - 1} after entry ${entryId}, including tool calls with their results.`;
  return `${formatSessionSummary(parsed.summary)}\n${range}\n\n${entries}`;
}
