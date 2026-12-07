export type RecallScope = "current" | "all";

/** `tool` is one tool call (name and arguments) plus the start of its result. */
export type RecallRole = "user" | "assistant" | "tool";

export interface SessionParseOptions {
  /** Index tool calls and tool results as `tool` documents. */
  indexTools: boolean;
  /** Longest tool result kept per tool document; the rest is cut. */
  maxToolResultChars: number;
}

export interface IndexedMessage {
  id: string;
  sessionId: string;
  sessionPath: string;
  sessionName: string;
  cwd: string;
  role: RecallRole;
  content: string;
  timestamp: number;
  entryId: string;
  messageIndex: number;
}

export interface SessionSummary {
  id: string;
  path: string;
  cwd: string;
  name?: string;
  created: number;
  modified: number;
  /** User and assistant messages, joined as `read` without an entry shows them. */
  messageCount: number;
  /** Documents in the search index, including tool documents. */
  documentCount: number;
  firstMessage: string;
  parentSessionPath?: string;
  tags?: string[];
}

export interface ParsedSession {
  summary: SessionSummary;
  documents: IndexedMessage[];
}

export interface CachedFileState {
  mtimeMs: number;
  size: number;
  summary: SessionSummary;
}

export interface RecallMatch {
  role: RecallRole | "tag";
  content: string;
  snippet: string;
  timestamp: number;
  entryId: string;
  score: number;
  terms: string[];
  /** Position among the session's user and assistant messages; a tool match shares the one before it. */
  messageIndex: number;
  matchSpans: Array<[number, number]>;
}

export interface RecallSearchResult {
  session: SessionSummary;
  score: number;
  matches: RecallMatch[];
  tags: string[];
}

export interface SyncProgress {
  indexed: number;
  total: number;
}

export interface SyncResult {
  discovered: number;
  indexed: number;
  removed: number;
  failed: Array<{ path: string; error: string }>;
}

export interface SearchOptions {
  cwd?: string;
  scope?: RecallScope;
  limit?: number;
  matchesPerSession?: number;
  /**
   * Also match the final query token as a prefix, for as-you-type search.
   * Ignored when the query ends with whitespace: that token is finished.
   */
  prefixLastToken?: boolean;
}

export interface RecallIndexOptions {
  agentDir: string;
  cacheFile?: string;
  indexDir?: string;
  tagFile?: string;
  concurrency?: number;
  parseOptions?: SessionParseOptions;
}
