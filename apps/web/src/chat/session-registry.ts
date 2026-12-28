import { api, watchChatRun } from "@neoread/api";
import type { ChatRun } from "@neoread/core";
import { ChatSession, type ChatTransport } from "./chat-session";
import { refreshAIConfig } from "../store";
import { matchesRun, watchRunWithReconnect } from "./run-stream";

const sessions = new Map<string, ChatSession>();
/** Viewer lifetime is independent of run lifetime. Active stores are never evicted. */
export function getChatSession(
  documentId: string,
  sessionId: string,
): ChatSession {
  const key = `${documentId}:${sessionId}`;
  const existing = sessions.get(key);
  if (existing) return existing;
  let run: ChatRun | undefined;
  let starting: Promise<ChatRun> | undefined;
  const latestRun = async (signal?: AbortSignal) =>
    (
      await api.chatSessions(
        documentId,
        signal
          ? AbortSignal.any([signal, AbortSignal.timeout(15_000)])
          : AbortSignal.timeout(15_000),
      )
    ).find((s) => s.id === sessionId)?.latestRun;
  const watch: NonNullable<ChatTransport["resume"]> = (active, signal, emit) =>
    watchRunWithReconnect(
      active,
      signal,
      emit,
      (current, abort, receive) =>
        watchChatRun(documentId, sessionId, current.id, abort, receive),
      () => latestRun(signal),
    );
  const io: ChatTransport = {
    messages: (_id, signal) =>
      api.sessionMessages(documentId, sessionId, signal),
    latestRun,
    resume: async (active, signal, emit) => {
      run = active;
      await watch(active, signal, emit);
    },
    stream: async (_id, input, signal, emit, onStarted) => {
      const target = {
        documentId,
        sessionId,
        userMessageId: input.userMessageId,
      };
      run = undefined;
      starting = api
        .startChatRun(documentId, sessionId, {
          ...input,
          attachments: input.attachments.map((i) => i.id),
        })
        .catch(async (error) => {
          // POST may have been accepted before its response was lost. Query by
          // stable question ID; never retry the POST automatically.
          const accepted = await latestRun();
          if (matchesRun(accepted, target)) return accepted;
          throw error;
        });
      try {
        run = await starting;
        onStarted(run);
        await watch(run, signal, emit);
      } finally {
        starting = undefined;
        if (!signal.aborted) void refreshAIConfig().catch(() => {});
      }
    },
    cancel: async (userMessageId) => {
      const active = starting
        ? await starting.catch(() => run ?? latestRun())
        : (run ?? (await latestRun()));
      if (matchesRun(active, { documentId, sessionId, userMessageId }))
        await api.cancelChatRun(documentId, sessionId, active.id);
    },
  };
  const session = new ChatSession(documentId, io, sessionId);
  sessions.set(key, session);
  if (sessions.size > 24) {
    for (const [oldKey, old] of sessions) {
      if (oldKey !== key && !old.getSnapshot().busy) {
        old.dispose();
        sessions.delete(oldKey);
        break;
      }
    }
  }
  return session;
}
