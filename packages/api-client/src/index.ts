import { consumeAnnotationStream } from "./annotation-stream";
import { diagnosticFetch, reportDiagnostic } from "./diagnostics";
import {
  uploadAttachment,
  type AttachmentUploadOptions,
} from "./attachment-upload";
import {
  diagnosticError,
  diagnosticRoute,
} from "../../neoread-core/src/diagnostics";
import {
  consumeTranslationStream,
  type TranslationEvent,
} from "./translation-stream";
import {
  ChatStreamError,
  consumeChatStream,
  type ChatStreamEvent,
} from "./chat-stream";
import createClient from "openapi-fetch";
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
  SourceReference,
  Processing,
  PDFBlock,
  AIConfig,
  AgentModel,
  LibraryPreferences,
  PaperMetadata,
  PaperMetadataField,
  ReadingStatus,
  JournalRankConfig,
  JournalRankResult,
} from "@neoread/core";
export { setDiagnosticReporter, reportDiagnostic } from "./diagnostics";
export { ChatStreamError, type ChatStreamEvent } from "./chat-stream";
let sessionToken = "";
export type CustomPrompt = { id: string; description: string; prompt: string };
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
export const client = createClient<paths>();
client.use({
  onRequest({ request }) {
    request.headers.set("Authorization", `Bearer ${sessionToken}`);
    reportDiagnostic({
      level: "info",
      event: "api.start",
      route: diagnosticRoute(new URL(request.url).pathname),
      method: request.method,
    });
    return request;
  },
  onResponse({ request, response }) {
    reportDiagnostic({
      level: response.ok ? "info" : "error",
      event: "api.finish",
      route: diagnosticRoute(new URL(request.url).pathname),
      method: request.method,
      status: response.status,
      requestId: response.headers.get("X-NeoRead-Request-ID") || undefined,
    });
    return response;
  },
  onError({ request }) {
    reportDiagnostic({
      level: "error",
      event: "api.failed",
      route: diagnosticRoute(new URL(request.url).pathname),
      method: request.method,
    });
    return;
  },
});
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
function annotationRequest<T>(path: string, init: RequestInit): Promise<T> {
  annotationSession ||= crypto.randomUUID();
  const operation = annotationQueue.then(() =>
    request<T>(path, {
      ...init,
      headers: { ...init.headers, "X-NeoRead-Undo-Session": annotationSession },
    }),
  );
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
  annotationStream: async (
    id: string,
    signal: AbortSignal,
    onRevision: (revision: string) => void,
  ) => {
    const response = await diagnosticFetch(
      `/api/documents/${encodeURIComponent(id)}/annotations/stream`,
      {
        headers: {
          Authorization: `Bearer ${sessionToken}`,
          Accept: "text/event-stream",
        },
        signal,
      },
    );
    if (
      !response.ok ||
      !response.body ||
      !response.headers.get("content-type")?.startsWith("text/event-stream")
    )
      throw new Error(`无法订阅批注 (${response.status})`);
    return consumeAnnotationStream(response.body, signal, onRevision);
  },
  translationStream: async (
    id: string,
    signal: AbortSignal,
    onEvent: (event: TranslationEvent) => void,
  ) => {
    const response = await diagnosticFetch(
      `/api/documents/${encodeURIComponent(id)}/translations/stream`,
      {
        headers: {
          Authorization: `Bearer ${sessionToken}`,
          Accept: "text/event-stream",
        },
        signal,
      },
    );
    if (
      !response.ok ||
      !response.body ||
      !response.headers.get("content-type")?.startsWith("text/event-stream")
    ) {
      throw new Error(`无法订阅译文 (${response.status})`);
    }
    return consumeTranslationStream(response.body, signal, onEvent);
  },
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
    request<Processing>(`/api/documents/${id}/assistance`),
  setAssistance: (
    id: string,
    action: "start" | "pause" | "resume" | "retranslate",
  ) =>
    request<Processing>(`/api/documents/${id}/assistance`, {
      method: "POST",
      body: JSON.stringify({ action }),
    }),
  processing: (signal?: AbortSignal) =>
    request<Processing[]>("/api/processing", { signal }),
  /** Accepts a background reparse; the server decides any translation follow-up from current settings. */
  reparseDocument: (id: string) =>
    request<Processing>(`/api/documents/${encodeURIComponent(id)}/reparse`, {
      method: "POST",
    }),
  process: (id: string) =>
    request<Processing>(`/api/documents/${id}/processing`, { method: "POST" }),
  blocks: (id: string, signal?: AbortSignal) =>
    request<PDFBlock[]>(`/api/documents/${id}/blocks`, { signal }),
  /** Whether the document already reads in the reader's first language. */
  documentLanguage: (id: string, language: "zh" | "en", signal?: AbortSignal) =>
    request<{ sameLanguage: boolean }>(
      `/api/documents/${id}/language?language=${language}`,
      { signal },
    ),
  aiConfig: (signal?: AbortSignal) =>
    request<AIConfig>("/api/ai/config", { signal }),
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
    request<ProviderSnapshot>("/api/ai/config", {
      headers: revisionHeader(revision),
      method: "PUT",
      body: JSON.stringify(config),
    }),
  testAI: (provider: string, bindingVersion: string) =>
    request<{ text: string }>(
      `/api/ai/test/${encodeURIComponent(provider)}?bindingVersion=${encodeURIComponent(bindingVersion)}`,
      {
        method: "POST",
      },
    ),
  documents: async (): Promise<Document[]> => {
    const { data, error } = await client.GET("/api/documents");
    if (error) throw new Error(error.error);
    return data;
  },
  import: (file: File, folder = "") => {
    const form = new FormData();
    if (folder.startsWith("smart:"))
      form.append("smartCategory", folder.slice(6));
    else if (folder)
      form.append(
        "folder",
        folder.startsWith("folder:") ? folder.slice(7) : folder,
      );
    form.append("file", file);
    return request<Document>("/api/documents", { method: "POST", body: form });
  },
  /** Import a paper from an arXiv ID, DOI, paper link, PDF link or title. */
  resolveDocument: (
    ref: string,
    options?: {
      folder?: string;
      smartCategory?: string;
    },
  ) =>
    request<Document>("/api/documents/resolve", {
      method: "POST",
      body: JSON.stringify({ ref, ...options }),
    }),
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
    patch: {
      title?: string;
      author?: string;
      category?: Document["category"];
      tags?: string[];
      folders?: string[];
      expectedFolders?: string[];
      favorite?: boolean;
      progress?: DocumentLocation;
      percentage?: number;
      metadata?: Partial<
        Pick<PaperMetadata, PaperMetadataField | "suggestedTitle">
      >;
      readingStatus?: ReadingStatus;
    },
  ) =>
    request<Document>(`/api/documents/${id}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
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
  annotations: (id: string, signal?: AbortSignal) =>
    request<Annotation[]>(`/api/documents/${id}/annotations`, { signal }),
  annotate: (
    id: string,
    annotation: Pick<
      Annotation,
      "kind" | "location" | "quote" | "note" | "color"
    >,
  ) =>
    annotationRequest<components["schemas"]["SavedAnnotation"]>(
      `/api/documents/${id}/annotations`,
      {
        method: "POST",
        body: JSON.stringify(annotation),
      },
    ),
  updateAnnotationNote: (id: string, annotation: string, note: string) =>
    annotationRequest<Annotation>(
      `/api/documents/${id}/annotations/${annotation}`,
      {
        method: "PATCH",
        body: JSON.stringify({ note }),
      },
    ),
  updateAnnotation: (
    id: string,
    annotation: string,
    patch: {
      note?: string;
      answerId?: string;
      resolved?: boolean;
      color?: string;
      tags?: string[];
    },
  ) =>
    annotationRequest<Annotation>(
      `/api/documents/${id}/annotations/${annotation}`,
      {
        method: "PATCH",
        body: JSON.stringify(patch),
      },
    ),
  documentNote: (id: string) =>
    request<{ body: string; updatedAt?: string }>(
      `/api/documents/${encodeURIComponent(id)}/note`,
    ),
  saveDocumentNote,
  undoAnnotation: (id: string) =>
    annotationRequest<{ undone: boolean; annotations: Annotation[] }>(
      `/api/documents/${encodeURIComponent(id)}/annotations/undo`,
      { method: "POST" },
    ),
  removeAnnotation: (id: string, annotation: string) =>
    annotationRequest<void>(`/api/documents/${id}/annotations/${annotation}`, {
      method: "DELETE",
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
  chatSessions: (id: string, signal?: AbortSignal) =>
    request<DocumentChatSession[]>(`/api/documents/${id}/chat-sessions`, {
      signal,
    }),
  createChatSession: (id: string, provider: string) =>
    request<DocumentChatSession>(`/api/documents/${id}/chat-sessions`, {
      method: "POST",
      body: JSON.stringify({ provider }),
    }),
  updateChatSession: (
    id: string,
    sessionId: string,
    patch: components["schemas"]["UpdateDocumentChatSession"],
  ) =>
    request<DocumentChatSession>(
      `/api/documents/${id}/chat-sessions/${sessionId}`,
      { method: "PATCH", body: JSON.stringify(patch) },
    ),
  deleteChatSession: (id: string, sessionId: string) =>
    request<{ ok: boolean }>(
      `/api/documents/${id}/chat-sessions/${sessionId}`,
      { method: "DELETE" },
    ),
  sessionMessages: (id: string, sessionId: string, signal?: AbortSignal) =>
    request<Message[]>(
      `/api/documents/${id}/chat-sessions/${sessionId}/messages`,
      { signal },
    ),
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
  ) =>
    request<ChatRun>(`/api/documents/${id}/chat-sessions/${sessionId}/chat`, {
      method: "POST",
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(30_000),
    }),
  cancelChatRun: (id: string, sessionId: string, runId: string) =>
    request<{ ok: boolean }>(
      `/api/documents/${id}/chat-sessions/${sessionId}/runs/${runId}/cancel`,
      { method: "POST", signal: AbortSignal.timeout(30_000) },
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
