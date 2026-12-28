import type { DocumentLocation } from "./location";

export type HarnessKind = "agy" | "claude" | "codex" | "dsh";
export interface ProviderSnapshot {
  revision: number;
  providers: Provider[];
  config: AIConfig;
  addedIds?: string[];
  affectedTasks?: ("chat" | "translation" | "following")[];
}
export interface ProviderCandidate {
  kind: HarnessKind;
  path: string;
  matchedEntryId?: string;
}
export interface Provider {
  kind: HarnessKind;
  source: "scan" | "manual";
  bindingVersion: string;
  statusCode: "available" | "invalid" | "unbound";
  id: string;
  name: string;
  available: boolean;
  binary: string;
  detail: string;
}
export interface SourceReference {
  /** Rendered page evidence, separate from extracted text. */
  pageImage?: {
    page: number;
    width: number;
    height: number;
    bytes: number;
    sourceId: string;
    corpusRevision: string;
    contentHash: string;
  };
  /** Validated source label from a completed document answer. */
  sourceId?: string;
  /** Original paragraph returned by document search or reading. */
  blockId?: string;
  corpusRevision?: string;
  contentHash?: string;
  precision?: "page" | "block" | "paragraph";
  text: string;
  location: DocumentLocation;
  kind?: "selection" | "section";
}
export interface ImageAttachment {
  id: string;
  page: number;
  label: string;
  caption?: string;
}
export interface WorkToolTrace {
  engine: "cli" | "go";
  request?: string;
  output?: string;
  result?: string;
  diff?: string;
  exitCode?: number;
  durationMs?: number;
  truncated?: boolean;
}
export interface LibraryResourceRef {
  id: string;
  kind: "document" | "passage" | "annotation";
  documentId: string;
  title: string;
  label?: string;
  blockId?: string;
  page?: number;
  annotationId?: string;
  contentHash?: string;
}

export interface ToolActivity {
  id: string;
  kind: "search" | "web" | "tool";
  tool: string;
  title: string;
  target?: string;
  url?: string;
  status:
    | "running"
    | "completed"
    | "failed"
    | "cancelled"
    | "unavailable"
    | "deferred";
  detail?: string;
  startedAt: string;
  finishedAt?: string;
  work?: WorkToolTrace;
  resources?: LibraryResourceRef[];
}
export interface WebSource {
  id: string;
  url: string;
  title: string;
  text?: string;
  kind: "search" | "page";
  retrievedAt: string;
  publishedAt?: string;
  truncated?: boolean;
}
export type WorkTimelinePart =
  | { kind: "reasoning" | "commentary"; text: string }
  | { kind: "tool"; toolId: string };

export interface Message {
  /** Local skill name explicitly selected for this user question. */
  skill?: string;
  tools?: ToolActivity[];
  workTimeline?: WorkTimelinePart[];
  webSources?: WebSource[];
  sessionId?: string;
  /** Provider-returned thinking, displayed separately and never added to answer context. */
  reasoning?: string;
  /** Navigation snapshot at send time; not an original-text citation. */
  readingLocation?: DocumentLocation;
  attachments?: ImageAttachment[];
  context?: string;
  references?: SourceReference[];
  id: string;
  documentId: string;
  role: "user" | "assistant";
  content: string;
  createdAt: string;
}
export interface AIConfig {
  primary: string;
  models: Record<string, string>;
  efforts?: Record<string, Record<string, string>>;
  translationProvider?: string;
  translationPaused?: boolean;
  translationModels?: Record<string, string>;
  translationEfforts?: Record<string, Record<string, string>>;
  translationPrompt?: string;
}
export interface AgentModel {
  provider: string;
  id: string;
  name: string;
  supportedEfforts?: string[];
  contextWindow?: number;
}
export type ModelTask = "chat" | "translation";
export interface ChatRun {
  providerName?: string;
  providerKind?: HarnessKind;
  id: string;
  sessionId: string;
  documentId: string;
  userMessageId: string;
  provider: string;
  status: "running" | "completed" | "failed" | "cancelled" | "interrupted";
  error?: string;
  startedAt: string;
  finishedAt?: string;
}
export interface DocumentChatSession {
  workDirectory?: string;
  id: string;
  documentId: string;
  title: string;
  provider: string;
  createdAt: string;
  updatedAt: string;
  latestRun?: ChatRun;
}
