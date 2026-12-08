import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import {
  migrateSessionEntries,
  parseSessionEntries,
  type FileEntry,
  type SessionHeader,
  type SessionMessageEntry,
} from "@earendil-works/pi-coding-agent";
import type { IndexedMessage, ParsedSession, RecallRole, SessionParseOptions, SessionSummary } from "./types.js";

const MAX_TITLE_CHARS = 160;
/** Tool arguments can hold whole files (write, edit); only their start is worth searching. */
const MAX_TOOL_ARGUMENT_CHARS = 1_500;
/**
 * Recall's own calls and results stay out: a search is already in the session
 * file when the index syncs, so its call would match itself first, and its
 * results quote other sessions that are indexed where the text came from.
 */
const UNINDEXED_TOOLS = new Set(["recall"]);
/** Bump when the documents the parser emits change, so existing indexes rebuild. */
export const PARSER_REVISION = 2;

export const DEFAULT_PARSE_OPTIONS: SessionParseOptions = { indexTools: true, maxToolResultChars: 3_000 };
/** What `read` without an entry returns, and what the index held before tool documents existed. */
export const CONVERSATION_ONLY: SessionParseOptions = { ...DEFAULT_PARSE_OPTIONS, indexTools: false };

function singleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function truncate(text: string, length: number): string {
  if (text.length <= length) return text;
  // Cutting between the two halves of an emoji leaves a lone surrogate, which the
  // native side's JSON parser rejects, failing the whole batch.
  let cut = Math.max(0, length - 1);
  if (/[\uD800-\uDBFF]/u.test(text.charAt(cut - 1))) cut--;
  return `${text.slice(0, cut).trimEnd()}…`;
}

/** Replace lone UTF-16 surrogates, which serde_json rejects. */
function wellFormed(text: string): string {
  return text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
}

function extractText(message: SessionMessageEntry["message"]): string {
  if (message.role !== "user" && message.role !== "assistant") return "";
  if (typeof message.content === "string") return message.content.trim();
  if (!Array.isArray(message.content)) return "";

  const text = message.content
    .flatMap((block) => (block.type === "text" && typeof block.text === "string" ? [block.text] : []))
    .join("\n")
    .trim();

  return text;
}

function blockText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((block) => (block?.type === "text" && typeof block.text === "string" ? [block.text] : []))
    .join("\n")
    .trim();
}

function toolCallText(name: string, args: unknown): string {
  const lines =
    args && typeof args === "object" && !Array.isArray(args)
      ? Object.entries(args).map(([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`)
      : args === undefined
        ? []
        : [JSON.stringify(args)];
  return truncate(wellFormed([name, ...lines].join("\n").trim()), MAX_TOOL_ARGUMENT_CHARS);
}

function toolOutputText(toolName: string, output: string, isError: boolean, options: SessionParseOptions): string {
  if (!output) return "";
  // Tool output can hold lone surrogates (binary read as text); the native JSON parser rejects them.
  return `${isError ? "error:\n" : ""}${truncate(wellFormed(output), options.maxToolResultChars)}`;
}

function getHeader(entries: FileEntry[], path: string): SessionHeader {
  const header = entries.find((entry): entry is SessionHeader => entry.type === "session");
  if (header) return header;

  return {
    type: "session",
    version: 3,
    id: basename(path, ".jsonl"),
    timestamp: new Date(0).toISOString(),
    cwd: "",
  };
}

function timestampOf(entry: SessionMessageEntry, fallback: number): number {
  const messageTimestamp = entry.message.timestamp;
  if (typeof messageTimestamp === "number" && Number.isFinite(messageTimestamp)) return Math.trunc(messageTimestamp);
  const parsed = Date.parse(entry.timestamp);
  return Math.trunc(Number.isFinite(parsed) ? parsed : fallback);
}

function joinConsecutiveMessages(documents: IndexedMessage[]): IndexedMessage[] {
  const joined: IndexedMessage[] = [];
  for (const document of documents) {
    const previous = joined.at(-1);
    // A tool document is one call and its result; joining a run of them would make
    // one huge document per agent loop.
    if (previous?.role === document.role && document.role !== "tool") {
      previous.content += `\n\n${document.content}`;
      previous.timestamp = document.timestamp;
      previous.entryId = document.entryId;
      continue;
    }
    joined.push({ ...document });
  }
  for (let index = 0; index < joined.length; index++) joined[index]!.messageIndex = index;
  return joined;
}

export function parseSessionContent(
  path: string,
  content: string,
  modified: number,
  options: SessionParseOptions = DEFAULT_PARSE_OPTIONS,
): ParsedSession {
  const entries = parseSessionEntries(content);
  migrateSessionEntries(entries);
  const header = getHeader(entries, path);

  let sessionName: string | undefined;
  for (const entry of entries) {
    if (entry.type === "session_info") {
      sessionName = entry.name?.trim() || undefined;
    }
  }

  const rawDocuments: IndexedMessage[] = [];
  // Tool calls waiting for their result, by call ID. A call's document is placed
  // where the call was made and takes the result's entry ID once it arrives.
  const pendingCalls = new Map<string, IndexedMessage>();
  const document = (entry: SessionMessageEntry, id: string, role: RecallRole, text: string): IndexedMessage => ({
    id,
    sessionId: header.id,
    sessionPath: path,
    sessionName: sessionName ?? "",
    cwd: header.cwd ?? "",
    role,
    content: text,
    timestamp: timestampOf(entry, modified),
    entryId: entry.id,
    messageIndex: 0,
  });

  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const message = entry.message;
    const role = message.role;

    if (role === "user" || role === "assistant") {
      const contentText = extractText(message);
      if (contentText) rawDocuments.push(document(entry, `${path}#${entry.id}`, role, contentText));
      if (role !== "assistant" || !options.indexTools || !Array.isArray(message.content)) continue;
      for (const block of message.content) {
        if (block.type !== "toolCall" || UNINDEXED_TOOLS.has(block.name)) continue;
        const call = document(entry, `${path}#${entry.id}:${block.id}`, "tool", toolCallText(block.name, block.arguments));
        rawDocuments.push(call);
        pendingCalls.set(block.id, call);
      }
      continue;
    }

    if (!options.indexTools) continue;
    if (role === "toolResult") {
      if (UNINDEXED_TOOLS.has(message.toolName)) continue;
      const output = toolOutputText(message.toolName, blockText(message.content), message.isError, options);
      const call = pendingCalls.get(message.toolCallId);
      pendingCalls.delete(message.toolCallId);
      if (call) {
        if (output) call.content = `${call.content}\n${output}`;
        call.entryId = entry.id;
        call.timestamp = timestampOf(entry, modified);
      } else {
        rawDocuments.push(
          document(entry, `${path}#${entry.id}`, "tool", [message.toolName, output].filter(Boolean).join("\n")),
        );
      }
    } else if (role === "bashExecution") {
      // A command the user ran with `!`.
      const failed = typeof message.exitCode === "number" && message.exitCode !== 0;
      const output = toolOutputText("bash", typeof message.output === "string" ? message.output.trim() : "", failed, options);
      rawDocuments.push(
        document(entry, `${path}#${entry.id}`, "tool", [toolCallText("bash", { command: message.command }), output].filter(Boolean).join("\n")),
      );
    }
  }

  const documents = joinConsecutiveMessages(rawDocuments);
  // The summary (title, message count, last update) describes the conversation as
  // it did before tool documents, so search, list and plain `read` agree on it.
  const conversation = options.indexTools
    ? joinConsecutiveMessages(rawDocuments.filter((item) => item.role !== "tool"))
    : documents;
  const firstUserMessage = conversation.find((document) => document.role === "user")?.content ?? "";
  const firstMessage = truncate(singleLine(firstUserMessage), MAX_TITLE_CHARS);
  const latestMessageTimestamp = conversation.reduce(
    (latest, document) => Math.max(latest, document.timestamp),
    0,
  );

  const created = Date.parse(header.timestamp);
  const summary: SessionSummary = {
    id: header.id,
    path,
    cwd: header.cwd ?? "",
    ...(sessionName ? { name: sessionName } : {}),
    created: Math.trunc(Number.isFinite(created) ? created : modified),
    modified: Math.trunc(latestMessageTimestamp || modified),
    messageCount: conversation.length,
    documentCount: documents.length,
    firstMessage,
    ...(header.parentSession ? { parentSessionPath: header.parentSession } : {}),
  };

  return { summary, documents };
}

export async function parseSessionFile(
  path: string,
  options: SessionParseOptions = DEFAULT_PARSE_OPTIONS,
): Promise<ParsedSession> {
  const [content, metadata] = await Promise.all([readFile(path, "utf8"), stat(path)]);
  return parseSessionContent(path, content, metadata.mtimeMs, options);
}
