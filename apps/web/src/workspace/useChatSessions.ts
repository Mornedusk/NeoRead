import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { api } from "@neoread/api";
import {
  type DocumentChatSession,
  type AIConfig,
  type Document as ReaderDocument,
} from "@neoread/core";

import { toast } from "sonner";

import { ChatSession } from "../chat/chat-session";
import { getChatSession } from "../chat/session-registry";

import { createDocumentChatSession } from "../chat/create-session";

import { useReaderStore } from "../store";
import { flushProgress } from "../progress";

export function useChatSessions({
  doc,
  aiConfig,
}: {
  doc: ReaderDocument;
  aiConfig: AIConfig | undefined;
}) {
  const [sessionCatalog, setSessionCatalog] = useState<{
    documentId: string;
    items: DocumentChatSession[];
  }>({ documentId: doc.id, items: [] });
  const [selectedSession, setSelectedSession] = useState<{
    documentId: string;
    id: string;
  }>({ documentId: doc.id, id: "" });
  const [sessionError, setSessionError] = useState("");
  const currentDocument = useRef(doc.id);
  currentDocument.current = doc.id;
  const sessions =
    sessionCatalog.documentId === doc.id ? sessionCatalog.items : [];
  let preferred =
    selectedSession.documentId === doc.id ? selectedSession.id : "";
  if (!preferred) {
    try {
      preferred = localStorage.getItem(`neoread.chat-session.${doc.id}`) || "";
    } catch {}
  }
  const currentSession =
    sessions.find((s) => s.id === preferred) ?? sessions[0];
  const entry = useReaderStore((s) =>
    s.providers.find((p) => p.id === aiConfig?.primary),
  );
  const provider = entry?.available ? entry.id : "";
  const sessionListSerial = useRef(0);
  const refreshSessions = useCallback(async () => {
    const serial = ++sessionListSerial.current;
    const items = await api.chatSessions(doc.id, AbortSignal.timeout(15_000));
    if (
      currentDocument.current === doc.id &&
      serial === sessionListSerial.current
    ) {
      setSessionCatalog({ documentId: doc.id, items });
      setSessionError("");
    }
  }, [doc.id]);
  const selectSession = (id: string) => {
    setSelectedSession({ documentId: doc.id, id });
    try {
      localStorage.setItem(`neoread.chat-session.${doc.id}`, id);
    } catch {}
  };
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        await refreshSessions();
      } catch (error) {
        if (alive) setSessionError((error as Error).message);
      } finally {
        if (alive) timer = setTimeout(poll, 3000);
      }
    };
    void poll();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [refreshSessions]);
  const emptySession = useMemo(() => new ChatSession(doc.id), [doc.id]);
  const session = currentSession
    ? getChatSession(doc.id, currentSession.id)
    : emptySession;
  const busy = useSyncExternalStore(
    session.subscribe,
    () => session.getSnapshot().busy,
  );
  const creatingSession = useRef(false);
  const newChatSession = async () => {
    if (creatingSession.current) return;
    creatingSession.current = true;
    try {
      await createDocumentChatSession(
        doc.id,
        provider,
        refreshSessions,
        (id) => {
          if (currentDocument.current === doc.id) selectSession(id);
        },
        { current: currentSession, chat: session.getSnapshot() },
      );
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      creatingSession.current = false;
    }
  };
  useEffect(() => {
    if (
      !currentSession ||
      currentSession.latestRun?.status !== "running" ||
      busy
    )
      return;
    const timer = setTimeout(() => void session.load(), 3000);
    return () => clearTimeout(timer);
  }, [
    currentSession?.latestRun?.id,
    currentSession?.latestRun?.status,
    busy,
    session,
  ]);
  const sendSerial = useRef(0);
  const [preparing, setSending] = useState(false);
  const sending = preparing || busy;
  const abort = useRef<AbortController | null>(null);
  useEffect(() => {
    session.activate();
    abort.current = null;
    if (currentSession) void session.load();
    setSending(false);
    return () => {
      sendSerial.current++;
      abort.current?.abort();
      // A viewer switch must not abort its independently owned run.
      void flushProgress().catch((e) => toast.error(e.message));
    };
  }, [doc.id, session]);
  return {
    sessionError,
    sessions,
    currentSession,
    provider,
    bindingVersion: entry?.bindingVersion,
    refreshSessions,
    selectSession,
    session,
    newChatSession,
    sendSerial,
    setSending,
    sending,
    abort,
  };
}
