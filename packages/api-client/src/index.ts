import { SSEProtocolError } from "./sse-stream";
import { consumeAnnotationStream } from "./annotation-stream";
import { diagnosticFetch, reportDiagnostic } from "./diagnostics";
import {
  uploadAttachment,
  type AttachmentUploadOptions,
} from "./attachment-upload";
import { diagnosticError } from "@neoread/core/diagnostics";
import {
  consumeTranslationStream,
  type TranslationEvent,
} from "./translation-stream";
import {
  ChatStreamError,
  consumeChatStream,
  type ChatStreamEvent,
} from "./chat-stream";
import { importForm } from "./import-form";
import type { components, paths } from "./schema";
import type {
  ChatRun,
  DocumentChatSession,
  Document,
  DocumentLocation,
  LibraryResourceRef,
  Annotation,
  Provider,
  ProviderSnapshot,
  ProviderCandidate,
  HarnessKind,
  Message,
  ReaderTheme,
  ReadingFocus,
  ReadingFocusLease,
  SourceReference,
  Processing,
  AssistanceAction,
  ProcessingControlStage,
  ProcessingControlAction,
  PDFBlock,
  AIConfig,
  AgentModel,
  LibraryPreferences,
  JournalRankConfig,
  JournalRankResult,
} from "@neoread/core";
export { setDiagnosticReporter, reportDiagnostic } from "./diagnostics";
export { ChatStreamError, type ChatStreamEvent } from "./chat-stream";
let sessionToken = "";
export type CustomPrompt = { id: string; description: string; prompt: string };
export type DeviceInfo = components["schemas"]["DeviceInfo"];
export type EnginePreference = components["schemas"]["EnginePreference"];
export type EnginePlan = components["schemas"]["EnginePlan"];
export type EngineStatus = components["schemas"]["EngineStatus"];
export type SkillSummary = components["schemas"]["SkillSummary"];
export type SkillDraft = components["schemas"]["SkillDraft"];
export function configureAPI(token: string) {
  sessionToken = token;
}
/** PDF.js reuses these credentials for both the initial request and byte ranges. */
export function paperAttachmentSource(
  documentId: string,
  attachmentId: string,
) {
  return {
    url: `/api/documents/${encodeURIComponent(documentId)}/attachments/${encodeURIComponent(attachmentId)}/file`,
    httpHeaders: { Authorization: `Bearer ${sessionToken}` },
  };
}
export function publicationURL(documentId: string, resource: string) {
  return `/pub/${encodeURIComponent(sessionToken)}/${encodeURIComponent(documentId)}/${resource}`;
}
/** The book's own cover, or the stored first page of a PDF. */
export function coverURL(documentId: string, revision?: number) {
  return publicationURL(
    documentId,
    `neoread-cover${revision ? `?v=${revision}` : ""}`,
  );
}
export function blockImageURL(
  documentId: string,
  blockId: string,
  revision?: string,
) {
  return publicationURL(
    documentId,
    `assets/${encodeURIComponent(blockId)}.png${revision ? `?v=${encodeURIComponent(revision)}` : ""}`,
  );
}
/** A failed request; `code` and `pages` identify a long paper to confirm. */
export class RequestError extends Error {
  constructor(
    message: string,
    readonly code?: string,
    readonly pages?: number,
    readonly status?: number,
  ) {
    super(message);
  }
}
function revisionHeader(revision: number) {
  return { "If-Match": JSON.stringify(String(revision)) };
}
async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await diagnosticFetch(path, {
    ...init,
    headers: {
      Authorization: `Bearer ${sessionToken}`,
      ...(init.body instanceof FormData
        ? {}
        : { "Content-Type": "application/json" }),
      ...init.headers,
    },
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new RequestError(
      data.error || `请求失败 (${response.status})`,
      data.code,
      data.pages,
      response.status,
    );
  }
  return response.status === 204 ? (undefined as T) : response.json();
}
// JSON operations bind the route, method, parameters, body and success type
// together at the transport boundary. Binary and streaming APIs own their bodies.
type Method = "get" | "put" | "post" | "patch" | "delete";
type JSONContent<T> = T extends { content: { "application/json": infer Data } }
  ? Data
  : never;
type Input<Op> = Op extends { parameters: infer Params }
  ? Params & {
      signal?: AbortSignal;
      send?: typeof request;
      query?: never;
      cookie?: never;
    } & (Op extends { requestBody: infer Body }
        ? { body: JSONContent<Body> }
        : { body?: never })
  : never;
type Result<Op> = Op extends { responses: infer R }
  ? 204 extends keyof R
    ? void
    : JSONContent<R[keyof R & (200 | 201 | 202)]>
  : never;
function json<P extends keyof paths, M extends Method>(
  method: M,
  template: P,
  input: Input<paths[P][M]>,
): Promise<Result<paths[P][M]>>;
function json(
  method: Method,
  template: string,
  input: {
    send?: typeof request;
    path?: Record<string, string>;
    header?: Record<string, string>;
    body?: unknown;
    signal?: AbortSignal;
  },
) {
  const url = template.replace(/\{(\w+)\}/g, (_, key) =>
    encodeURIComponent(input.path![key]),
  );
  return (input.send ?? request)(url, {
    method: method.toUpperCase(),
    headers: input.header,
    body: JSON.stringify(input.body),
    signal: input.signal,
  });
}

// Fetch keepalive has a shared 64 KiB in-flight body budget. Leave headroom,
// and retain ordinary saving for large notes / concurrent requests.
let noteKeepaliveBytes = 0;
async function saveDocumentNote(id: string, body: string) {
  const payload = JSON.stringify({ body });
  const bytes = new TextEncoder().encode(payload).byteLength;
  const keepalive = noteKeepaliveBytes + bytes <= 60 * 1024;
  if (keepalive) noteKeepaliveBytes += bytes;
  try {
    return await request<{ body: string; updatedAt?: string }>(
      `/api/documents/${encodeURIComponent(id)}/note`,
      { method: "PUT", body: payload, keepalive },
    );
  } finally {
    if (keepalive) noteKeepaliveBytes -= bytes;
  }
}
// Keep annotation writes and undo in the same client order, including failures.
let annotationQueue = Promise.resolve();
let annotationSession = "";
function annotationWrite() {
  annotationSession ||= crypto.randomUUID();
  return {
    header: { "X-NeoRead-Undo-Session": annotationSession },
    send: annotationRequest,
  };
}
function annotationRequest<T>(url: string, init?: RequestInit): Promise<T> {
  // Snapshot the serialized request before waiting for earlier writes.
  const operation = annotationQueue.then(() => request<T>(url, init));
  annotationQueue = operation.then(
    () => {},
    () => {},
  );
  return operation;
}
export type PaperAttachment = components["schemas"]["PaperAttachment"];
export type PaperRefreshProgress =
  components["schemas"]["PaperRefreshProgress"];
export type ChapterTranslationStatus =
  paths["/api/documents/{id}/translations/page-range-status"]["post"]["responses"]["200"]["content"]["application/json"];
export type LocalModels = components["schemas"]["LocalModels"];
export type LocalModelID = components["schemas"]["LocalModelID"];
export type LocalModelUpdate = components["schemas"]["LocalModelUpdate"];

async function fetchMarkdownExport(
  id: string,
  format: "markdown" | "zip",
  signal?: AbortSignal,
  selection?: {
    notesMarkdown: string;
    sources?: ("original" | "translation")[];
  },
  annotations = false,
): Promise<Blob> {
  const response = await diagnosticFetch(
    `/api/documents/${encodeURIComponent(id)}/translations/export?format=${format}${annotations ? "&annotations=1" : ""}`,
    {
      method: selection ? "POST" : "GET",
      headers: {
        Authorization: `Bearer ${sessionToken}`,
        ...(selection && { "Content-Type": "application/json" }),
      },
      body: selection && JSON.stringify(selection),
      signal,
    },
  );
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new RequestError(data.error || `导出失败 (${response.status})`);
  }
  return response.blob();
}

export function isNoteImagePath(path: string): boolean {
  return /^assets\/[0-9a-f]{64}\.(png|jpg|gif|webp)$/.test(path);
}

function updateAnnotation(
  id: string,
  annotation: string,
  patch: Input<
    paths["/api/documents/{id}/annotations/{annotation}"]["patch"]
  >["body"],
): Promise<Annotation> {
  return json("patch", "/api/documents/{id}/annotations/{annotation}", {
    path: { id, annotation },
    body: patch,
    ...annotationWrite(),
  });
}

async function subscribe(
  id: string,
  kind: "annotation" | "translation",
  signal: AbortSignal,
  consume: (body: ReadableStream<Uint8Array>) => Promise<void>,
) {
  const response = await diagnosticFetch(
    `/api/documents/${encodeURIComponent(id)}/${kind}s/stream`,
    {
      headers: {
        Authorization: `Bearer ${sessionToken}`,
        Accept: "text/event-stream",
      },
      signal,
    },
  );
  const label = kind === "annotation" ? "批注" : "译文";
  if (!response.ok) throw new Error(`无法订阅${label} (${response.status})`);
  try {
    if (
      !response.body ||
      !response.headers.get("content-type")?.startsWith("text/event-stream")
    ) {
      await response.body?.cancel().catch(() => {});
      throw new SSEProtocolError(`无法订阅${label} (${response.status})`);
    }
    await consume(response.body);
  } catch (error) {
    if (!signal.aborted && error instanceof SSEProtocolError)
      reportDiagnostic({
        level: "error",
        event: `${kind}.stream_rejected`,
        requestId: response.headers.get("X-NeoRead-Request-ID") || undefined,
        detail: "protocol",
      });
    throw error;
  }
}

export const api = {
  uploadNoteImage: (id: string, file: Blob) =>
    request<{ path: string }>(
      `/api/documents/${encodeURIComponent(id)}/note-images`,
      {
        method: "POST",
        headers: { "Content-Type": file.type || "application/octet-stream" },
        body: file,
      },
    ),
  noteImage: async (path: string, signal?: AbortSignal): Promise<Blob> => {
    if (!isNoteImagePath(path)) throw new Error("不是文献库图片");
    const response = await diagnosticFetch(
      `/api/note-images/${path.slice("assets/".length)}`,
      {
        headers: { Authorization: `Bearer ${sessionToken}` },
        signal,
      },
    );
    if (!response.ok)
      throw new RequestError(
        `读取图片失败 (${response.status})`,
        undefined,
        undefined,
        response.status,
      );
    return response.blob();
  },
  paperRefreshStatus: () =>
    request<PaperRefreshProgress>("/api/diagnostics/paper-refresh"),
  startPaperRefresh: () =>
    request<PaperRefreshProgress>("/api/diagnostics/paper-refresh", {
      method: "POST",
    }),
  paperAttachments: (id: string) =>
    request<PaperAttachment[]>(
      `/api/documents/${encodeURIComponent(id)}/attachments`,
    ),
  addPaperAttachment: (
    id: string,
    file: File,
    options?: AttachmentUploadOptions,
  ) =>
    uploadAttachment<PaperAttachment>(
      `/api/documents/${encodeURIComponent(id)}/attachments`,
      sessionToken,
      file,
      options,
    ),
  addPaperLink: (id: string, title: string, url: string) =>
    request<PaperAttachment>(
      `/api/documents/${encodeURIComponent(id)}/attachments`,
      {
        method: "POST",
        body: JSON.stringify({ title, url }),
      },
    ),
  renamePaperAttachment: (id: string, attachment: string, title: string) =>
    request<PaperAttachment>(
      `/api/documents/${encodeURIComponent(id)}/attachments/${encodeURIComponent(attachment)}`,
      {
        method: "PATCH",
        body: JSON.stringify({ title }),
      },
    ),
  removePaperAttachment: (id: string, attachment: string) =>
    request<void>(
      `/api/documents/${encodeURIComponent(id)}/attachments/${encodeURIComponent(attachment)}`,
      { method: "DELETE" },
    ),
  downloadPaperAttachment: async (
    id: string,
    attachment: string,
    signal?: AbortSignal,
  ): Promise<Blob> => {
    const source = paperAttachmentSource(id, attachment);
    const response = await diagnosticFetch(source.url, {
      headers: source.httpHeaders,
      signal,
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new RequestError(data.error || `附件下载失败 (${response.status})`);
    }
    return response.blob();
  },
  navigation: (id: string) =>
    request<import("@neoread/core").DocumentNavigation>(
      `/api/documents/${encodeURIComponent(id)}/navigation`,
    ),
  saveNavigation: (
    id: string,
    navigation: import("@neoread/core").DocumentNavigation,
  ) =>
    request<import("@neoread/core").DocumentNavigation>(
      `/api/documents/${encodeURIComponent(id)}/navigation`,
      {
        method: "PUT",
        body: JSON.stringify(navigation),
      },
    ),
  journalRankConfig: () =>
    request<JournalRankConfig>("/api/journal-ranks/config"),
  saveJournalRankConfig: (config: {
    enabled: boolean;
    filterMode: JournalRankConfig["filterMode"];
    selected: string[];
    key?: string;
  }) =>
    request<JournalRankConfig>("/api/journal-ranks/config", {
      method: "PUT",
      body: JSON.stringify(config),
    }),
  documentJournalRank: (id: string, refresh = false) =>
    request<JournalRankResult>(
      `/api/documents/${encodeURIComponent(id)}/journal-rank${refresh ? "?refresh=1" : ""}`,
    ),
  translateSelection: (
    selection: { text: string; context?: { before: string; after: string } },
    signal: AbortSignal,
  ) =>
    request<{ text: string }>("/api/translate-selection", {
      method: "POST",
      body: JSON.stringify({ text: selection.text, ...selection.context }),
      signal,
    }),
  annotationStream: (
    id: string,
    signal: AbortSignal,
    onRevision: (revision: string) => void,
  ) =>
    subscribe(id, "annotation", signal, (body) =>
      consumeAnnotationStream(body, signal, onRevision),
    ),
  translationStream: (
    id: string,
    signal: AbortSignal,
    onEvent: (event: TranslationEvent) => void,
  ) =>
    subscribe(id, "translation", signal, (body) =>
      consumeTranslationStream(body, signal, onEvent),
    ),
  translations: (id: string, signal?: AbortSignal) =>
    request<import("@neoread/core").TranslationBlock[]>(
      `/api/documents/${id}/translations`,
      { signal },
    ),
  /** `annotations` adds translated marks for the print renderer only. */
  exportTranslation: (
    id: string,
    format: "markdown" | "zip",
    signal?: AbortSignal,
    { annotations = false }: { annotations?: boolean } = {},
  ) => fetchMarkdownExport(id, format, signal, undefined, annotations),
  exportMarkdownArchive: (
    id: string,
    sources: ("original" | "translation")[],
    notesMarkdown: string,
    signal?: AbortSignal,
  ) => fetchMarkdownExport(id, "zip", signal, { sources, notesMarkdown }),
  translate: (id: string, blockId = "", force = false) =>
    request<{ queued: boolean }>(`/api/documents/${id}/translations`, {
      method: "POST",
      body: JSON.stringify({ blockId, force }),
    }),
  /** Converts one block's image now, leaving any text translation untouched. */
  convert: (id: string, blockId: string) =>
    request<{ queued: boolean }>(`/api/documents/${id}/conversions`, {
      method: "POST",
      body: JSON.stringify({ blockId }),
    }),
  /** Queues the entire page range through the shared translation workers. */
  translateRange: (
    id: string,
    fromPage: number,
    toPage: number,
    retranslate = false,
  ) =>
    request<{
      queued: number;
      characters: number;
      nextPage: number;
      /** The chapter's pages are parsed first, then translated. */
      parsing: boolean;
    }>(`/api/documents/${id}/translations/range`, {
      method: "POST",
      body: JSON.stringify({ fromPage, toPage, retranslate }),
    }),
  chapterTranslationStatus: (
    id: string,
    chapter: { fromPage: number; toPage: number },
    signal?: AbortSignal,
  ) =>
    request<ChapterTranslationStatus>(
      `/api/documents/${id}/translations/page-range-status`,
      {
        method: "POST",
        body: JSON.stringify(chapter),
        signal,
      },
    ),
  assistance: (id: string) =>
    json("get", "/api/documents/{id}/assistance", { path: { id } }),
  setAssistance: (id: string, action: AssistanceAction) =>
    json("post", "/api/documents/{id}/assistance", {
      path: { id },
      body: { action },
    }),
  setReadingFocus: (focus: ReadingFocus) =>
    request<void>("/api/reading-focus", {
      method: "PUT",
      body: JSON.stringify(focus),
    }),
  clearReadingFocus: (lease: ReadingFocusLease) =>
    request<void>("/api/reading-focus", {
      method: "DELETE",
      body: JSON.stringify(lease),
      keepalive: true,
    }),
  processing: (signal?: AbortSignal) =>
    request<Processing[]>("/api/processing", { signal }),
  /** Accepts a background reparse; the server decides any translation follow-up from current settings. */
  reparseDocument: (id: string) =>
    request<Processing>(`/api/documents/${encodeURIComponent(id)}/reparse`, {
      method: "POST",
    }),
  controlProcessing: (
    id: string,
    stage: ProcessingControlStage,
    action: ProcessingControlAction,
  ) =>
    json("post", "/api/documents/{id}/processing/control", {
      path: { id },
      body: { stage, action },
    }),
  blocks: (id: string, signal?: AbortSignal) =>
    request<PDFBlock[]>(`/api/documents/${id}/blocks`, { signal }),
  /** Whether the document already reads in the reader's first language. */
  documentLanguage: (id: string, language: "zh" | "en", signal?: AbortSignal) =>
    request<{ sameLanguage: boolean }>(
      `/api/documents/${id}/language?language=${language}`,
      { signal },
    ),
  aiConfig: (signal?: AbortSignal) => json("get", "/api/ai/config", { signal }),
  agentModels: (
    provider: string,
    signal?: AbortSignal,
    bindingVersion?: string,
  ) =>
    request<AgentModel[]>(
      `/api/ai/models?provider=${encodeURIComponent(provider)}` +
        (bindingVersion
          ? "&bindingVersion=" + encodeURIComponent(bindingVersion)
          : ""),
      { signal },
    ),
  saveAIConfig: (config: AIConfig, revision: number) =>
    json("put", "/api/ai/config", {
      header: revisionHeader(revision),
      body: config,
    }),
  testAI: (provider: string, bindingVersion: string) =>
    request<{ text: string }>(
      `/api/ai/test/${encodeURIComponent(provider)}?bindingVersion=${encodeURIComponent(bindingVersion)}`,
      {
        method: "POST",
      },
    ),
  documents: (signal?: AbortSignal): Promise<Document[]> =>
    json("get", "/api/documents", { signal }),
  import: (file: File, folder = "") =>
    request<Document>("/api/documents", {
      method: "POST",
      body: importForm(file, folder),
    }),
  /** Import a paper from an arXiv ID, DOI, paper link, PDF link or title. */
  resolveDocument: (
    ref: string,
    options?: {
      folder?: string;
      smartCategory?: string;
    },
  ): Promise<Document> =>
    json("post", "/api/documents/resolve", { body: { ref, ...options } }),
  lookupMetadata: (id: string) =>
    request<Document>(
      `/api/documents/${encodeURIComponent(id)}/metadata/lookup`,
      { method: "POST" },
    ),
  removeDocument: (id: string) =>
    request<void>(`/api/documents/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  trashDocument: (id: string) =>
    request<Document>(`/api/documents/${encodeURIComponent(id)}/trash`, {
      method: "POST",
    }),
  relateDocuments: (id: string, other: string) =>
    request<Document>(
      `/api/documents/${encodeURIComponent(id)}/related/${encodeURIComponent(other)}`,
      { method: "PUT" },
    ),
  unrelateDocuments: (id: string, other: string) =>
    request<Document>(
      `/api/documents/${encodeURIComponent(id)}/related/${encodeURIComponent(other)}`,
      { method: "DELETE" },
    ),
  mergeDocuments: (id: string, from: string[]) =>
    request<{ document: Document; trashed: string[] }>(
      `/api/documents/${encodeURIComponent(id)}/merge`,
      { method: "POST", body: JSON.stringify({ from }) },
    ),
  restoreDocument: (id: string) =>
    request<Document>(`/api/documents/${encodeURIComponent(id)}/restore`, {
      method: "POST",
    }),
  trash: () => request<Document[]>(`/api/trash`),
  emptyTrash: () =>
    request<{ removed: number }>(`/api/trash`, {
      method: "DELETE",
    }),
  classify: (id: string) =>
    request<Document>(`/api/documents/${id}/classification`, {
      method: "POST",
    }),
  update: (
    id: string,
    patch: Input<paths["/api/documents/{id}"]["patch"]>["body"],
  ): Promise<Document> =>
    json("patch", "/api/documents/{id}", { path: { id }, body: patch }),
  saveCover: (id: string, image: Blob) =>
    request<void>(`/api/documents/${encodeURIComponent(id)}/cover`, {
      method: "PUT",
      headers: { "Content-Type": "image/jpeg" },
      body: image,
    }),
  migrateLegacyAnnotations: () =>
    request<{ migrated: number; skipped: number; failed: number }>(
      "/api/annotations/migrate-legacy",
      { method: "POST" },
    ),
  recoverAnnotations: (id: string, force = false) =>
    request<{ checked: boolean }>(`/api/documents/${id}/annotations/recover`, {
      method: "POST",
      body: JSON.stringify({ force }),
    }),
  annotations: (id: string, signal?: AbortSignal): Promise<Annotation[]> =>
    json("get", "/api/documents/{id}/annotations", { path: { id }, signal }),
  annotate: (
    id: string,
    annotation: Pick<
      Annotation,
      "kind" | "location" | "quote" | "note" | "color"
    >,
  ) =>
    json("post", "/api/documents/{id}/annotations", {
      path: { id },
      body: annotation,
      ...annotationWrite(),
    }),
  updateAnnotationNote: (id: string, annotation: string, note: string) =>
    updateAnnotation(id, annotation, { note }),
  updateAnnotation,
  documentNote: (id: string) =>
    request<{ body: string; updatedAt?: string }>(
      `/api/documents/${encodeURIComponent(id)}/note`,
    ),
  saveDocumentNote,
  undoAnnotation: (id: string) =>
    json("post", "/api/documents/{id}/annotations/undo", {
      path: { id },
      ...annotationWrite(),
    }),
  removeAnnotation: (id: string, annotation: string) =>
    json("delete", "/api/documents/{id}/annotations/{annotation}", {
      path: { id, annotation },
      ...annotationWrite(),
    }),
  skills: (signal?: AbortSignal) =>
    request<SkillSummary[]>("/api/skills", { signal }),
  draftSkill: (
    input: components["schemas"]["DraftSkillRequest"],
    signal?: AbortSignal,
  ) =>
    request<SkillDraft>("/api/skills/draft", {
      method: "POST",
      body: JSON.stringify(input),
      signal,
    }),
  saveSkill: (
    input: components["schemas"]["SaveSkillRequest"],
    signal?: AbortSignal,
  ) =>
    request<SkillSummary>("/api/skills", {
      method: "POST",
      body: JSON.stringify(input),
      signal,
    }),
  messages: (id: string, signal?: AbortSignal) =>
    request<Message[]>(`/api/documents/${id}/messages`, { signal }),
  chooseChatWorkDirectory: (signal?: AbortSignal) =>
    request<{ directory: string }>("/api/chat-workspaces/choose-directory", {
      method: "POST",
      signal,
    }),
  chatWorkspaces: (signal?: AbortSignal) =>
    request<components["schemas"]["ChatWorkspace"][]>("/api/chat-workspaces", {
      signal,
    }),
  chatSessions: (
    id: string,
    signal?: AbortSignal,
  ): Promise<DocumentChatSession[]> =>
    json("get", "/api/documents/{id}/chat-sessions", { path: { id }, signal }),
  createChatSession: (
    id: string,
    provider: string,
  ): Promise<DocumentChatSession> =>
    json("post", "/api/documents/{id}/chat-sessions", {
      path: { id },
      body: { provider },
    }),
  updateChatSession: (
    id: string,
    session: string,
    patch: components["schemas"]["UpdateDocumentChatSession"],
  ) =>
    json("patch", "/api/documents/{id}/chat-sessions/{session}", {
      path: { id, session },
      body: patch,
    }),
  deleteChatSession: (id: string, session: string) =>
    json("delete", "/api/documents/{id}/chat-sessions/{session}", {
      path: { id, session },
    }),
  sessionMessages: (
    id: string,
    session: string,
    signal?: AbortSignal,
  ): Promise<Message[]> =>
    json("get", "/api/documents/{id}/chat-sessions/{session}/messages", {
      path: { id, session },
      signal,
    }),
  startChatRun: (
    id: string,
    sessionId: string,
    input: {
      provider: string;
      bindingVersion?: string;
      prompt: string;
      skill?: string;
      context: string;
      userMessageId?: string;
      references: SourceReference[];
      attachments: string[];
      readingLocation?: DocumentLocation;
    },
  ): Promise<ChatRun> =>
    json("post", "/api/documents/{id}/chat-sessions/{session}/chat", {
      path: { id, session: sessionId },
      body: input,
      signal: AbortSignal.timeout(30_000),
    }),
  cancelChatRun: (id: string, session: string, run: string) =>
    json(
      "post",
      "/api/documents/{id}/chat-sessions/{session}/runs/{run}/cancel",
      { path: { id, session, run }, signal: AbortSignal.timeout(30_000) },
    ),
  liveReadSource: (
    id: string,
    session: string,
    run: string,
    attempt: string,
    source: string,
    signal?: AbortSignal,
  ) =>
    request<SourceReference>(
      `/api/documents/${encodeURIComponent(id)}/chat-sessions/${encodeURIComponent(session)}/runs/${encodeURIComponent(run)}/read-sources/${encodeURIComponent(attempt)}/${encodeURIComponent(source)}`,
      { signal },
    ),
  resolveLibraryPassage: (resource: LibraryResourceRef) =>
    request<DocumentLocation>(
      `/api/documents/${encodeURIComponent(resource.documentId)}/library-passage`,
      {
        method: "POST",
        body: JSON.stringify({
          blockId: resource.blockId,
          page: resource.page,
          contentHash: resource.contentHash,
        }),
      },
    ),
  validateEvidence: (id: string, message: string, source: string) =>
    request<{ valid: boolean }>(
      `/api/documents/${encodeURIComponent(id)}/messages/${encodeURIComponent(message)}/sources/${encodeURIComponent(source)}`,
    ),
  providers: () => request<Provider[]>("/api/providers"),
  providerSnapshot: (signal?: AbortSignal) =>
    request<ProviderSnapshot>("/api/providers?include=config", { signal }),
  providerCandidates: (kind: HarnessKind, signal?: AbortSignal) =>
    request<ProviderCandidate[]>(
      "/api/providers/candidates?kind=" + encodeURIComponent(kind),
      { signal },
    ),
  scanProviders: (revision: number) =>
    request<ProviderSnapshot>("/api/providers/scan", {
      method: "POST",
      headers: revisionHeader(revision),
    }),
  addProvider: (
    revision: number,
    entry: { kind: HarnessKind; name?: string; path: string },
  ) =>
    request<ProviderSnapshot>("/api/providers", {
      method: "POST",
      headers: revisionHeader(revision),
      body: JSON.stringify(entry),
    }),
  editProvider: (
    revision: number,
    id: string,
    entry: { name?: string; path?: string },
  ) =>
    request<ProviderSnapshot>("/api/providers/" + encodeURIComponent(id), {
      method: "PATCH",
      headers: revisionHeader(revision),
      body: JSON.stringify(entry),
    }),
  deleteProvider: (
    revision: number,
    id: string,
    replacements: { replaceChat?: string; replaceTranslation?: string },
  ) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(replacements))
      if (value) query.set(key, value);
    return request<ProviderSnapshot>(
      "/api/providers/" +
        encodeURIComponent(id) +
        (query.size ? "?" + query : ""),
      { method: "DELETE", headers: revisionHeader(revision) },
    );
  },
  /** Rename a category across a library, or remove it when `to` is omitted. */
  changeLibraryFolder: (
    from: string,
    to?: string,
    /** The library's sidebar preferences, saved in the same transaction. */
    preferences?: LibraryPreferences["papers"],
  ) =>
    request<{ changed: number }>(`/api/library/folders`, {
      method: "POST",
      body: JSON.stringify({ from, to, preferences }),
    }),
  changeLibraryTag: (
    from: string,
    to?: string,
    expectedDocumentIds?: string[],
  ) =>
    request<{ changed: number }>(`/api/library/tags`, {
      method: "POST",
      body: JSON.stringify({ from, to, expectedDocumentIds }),
    }),
  backfillPaperTitles: () =>
    request<{ translated: number; failed: number }>(
      "/api/library/title-translations",
      { method: "POST" },
    ),
  libraryPreferences: () =>
    request<LibraryPreferences>("/api/preferences/library"),
  saveLibraryPreferences: (preferences: LibraryPreferences) =>
    request<LibraryPreferences>("/api/preferences/library", {
      method: "PUT",
      body: JSON.stringify(preferences),
    }),
  shortcutPreferences: () =>
    request<Record<string, { key: string; shift: boolean }>>(
      "/api/preferences/shortcuts",
    ),
  saveShortcutPreferences: (
    preferences: Record<string, { key: string; shift: boolean }>,
  ) =>
    request<Record<string, { key: string; shift: boolean }>>(
      "/api/preferences/shortcuts",
      { method: "PUT", body: JSON.stringify(preferences) },
    ),
  fontPreferences: () =>
    request<{ families?: string[] }>("/api/preferences/fonts"),
  customPromptPreferences: () =>
    request<{ prompts?: CustomPrompt[] }>("/api/preferences/chat-prompts"),
  saveCustomPromptPreferences: (prompts: CustomPrompt[]) =>
    request<{ prompts: CustomPrompt[] }>("/api/preferences/chat-prompts", {
      method: "PUT",
      body: JSON.stringify({ prompts }),
    }),
  saveFontPreferences: (preferences: { families: string[] }) =>
    request<{ families: string[] }>("/api/preferences/fonts", {
      method: "PUT",
      body: JSON.stringify(preferences),
    }),
  localEngine: (signal?: AbortSignal) =>
    json("get", "/api/local-engine", { signal }),
  configureLocalEngine: (body: EnginePreference, signal?: AbortSignal) =>
    json("put", "/api/local-engine", { body, signal }),
  reprobeLocalEngine: (signal?: AbortSignal) =>
    json("post", "/api/local-engine/reprobe", { signal }),
  localModels: (signal?: AbortSignal) =>
    request<LocalModels>("/api/local-models", { signal }),
  updateLocalModels: (payload: LocalModelUpdate) =>
    request<LocalModels>("/api/local-models", {
      method: "PUT",
      body: JSON.stringify(payload),
    }),
  downloadLocalModel: (id: LocalModelID, cancel = false) =>
    request<LocalModels>(`/api/local-models/${id}/download`, {
      method: cancel ? "DELETE" : "POST",
    }),
  settings: () => request<Partial<ReaderTheme>>("/api/settings"),
  saveSettings: (theme: ReaderTheme) =>
    request<ReaderTheme>("/api/settings", {
      method: "PUT",
      body: JSON.stringify(theme),
    }),
};
export async function chat(
  id: string,
  provider: string,
  prompt: string,
  context: string,
  signal: AbortSignal,
  onDelta: (text: string) => void,
  references: SourceReference[] = [],
  attachments: string[] = [],
  onFallback?: (message: string) => void,
  onEvent?: (event: ChatStreamEvent) => void,
  readingLocation?: DocumentLocation,
  userMessageId?: string,
  skill?: string,
  bindingVersion?: string,
) {
  const response = await diagnosticFetch(`/api/documents/${id}/chat`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${sessionToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      provider,
      bindingVersion,
      prompt,
      context,
      references,
      readingLocation,
      attachments,
      userMessageId,
      skill,
    }),
    signal,
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error || `AI 请求失败 (${response.status})`);
  }
  if (!response.body) throw new Error("没有收到 AI 输出");
  try {
    await consumeChatStream(response.body, signal, (event) => {
      onEvent?.(event);
      if (event.event === "delta") onDelta(event.data.text);
      if (event.event === "fallback") onFallback?.(event.data.message);
    });
    reportDiagnostic({
      level: "info",
      event: "chat.stream_finish",
      requestId: response.headers.get("X-NeoRead-Request-ID") || undefined,
    });
  } catch (error) {
    reportDiagnostic({
      level: signal.aborted ? "info" : "error",
      event: signal.aborted ? "chat.stream_cancelled" : "chat.stream_failed",
      requestId: response.headers.get("X-NeoRead-Request-ID") || undefined,
      ...diagnosticError(error),
    });
    throw error;
  }
}

/** Attach/replay a run without starting another model request. */
export async function watchChatRun(
  id: string,
  sessionId: string,
  runId: string,
  signal: AbortSignal,
  emit: (event: ChatStreamEvent) => void,
) {
  const response = await diagnosticFetch(
    `/api/documents/${id}/chat-sessions/${sessionId}/runs/${runId}/events`,
    { headers: { Authorization: `Bearer ${sessionToken}` }, signal },
  );
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    const message = data.error || `读取运行失败 (${response.status})`;
    if (
      response.status !== 408 &&
      response.status !== 429 &&
      response.status < 500
    )
      throw new ChatStreamError(message, "provider");
    throw new Error(message);
  }
  if (!response.body) throw new Error("没有收到运行事件");
  await consumeChatStream(response.body, signal, emit);
}
