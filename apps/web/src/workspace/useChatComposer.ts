import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import {
  type Document as ReaderDocument,
  type ReaderAdapter,
  type ReaderSelection,
  type ImageAttachment,
} from "@neoread/core";

import { toast } from "sonner";

import { readingContext } from "../chat/reading-context";

import { useReaderStore } from "../store";

import type { useReaderNavigation } from "./useReaderNavigation";
import type { useChatSessions } from "./useChatSessions";
import type { useAnnotationState } from "./useAnnotationState";
import type { useReaderPanels } from "./useReaderPanels";
export function useChatComposer({
  readerNavigation,
  chatSessions,
  annotationState,
  readerPanels,
  doc,
  adapter,
  aiModelSaving,
  onSettings,
}: {
  readerNavigation: ReturnType<typeof useReaderNavigation>;
  chatSessions: ReturnType<typeof useChatSessions>;
  annotationState: ReturnType<typeof useAnnotationState>;
  readerPanels: ReturnType<typeof useReaderPanels>;
  doc: ReaderDocument;
  adapter: ReaderAdapter | undefined;
  aiModelSaving: boolean;
  onSettings: () => void;
}) {
  const { renderBlockImage } = readerNavigation;
  const { currentSession, abort, session, provider, setSending, sendSerial } =
    chatSessions;
  const { selection, setSelection } = annotationState;
  const { setRight, setRightTab } = readerPanels;
  const [prompt, setPrompt] = useState("");
  const [skill, setSkill] = useState<string>();
  const [quotes, setQuotes] = useState<ReaderSelection[]>([]);
  const [images, setImages] = useState<ImageAttachment[]>([]);
  const [previewImage, setPreviewImage] = useState<ImageAttachment>();
  const renderPreviewImage = useMemo(
    () =>
      previewImage && renderBlockImage
        ? (signal: AbortSignal) => renderBlockImage(previewImage.id, signal)
        : undefined,
    [previewImage, renderBlockImage],
  );
  const composeInput = useRef<HTMLTextAreaElement>(null);
  const composerDrafts = useRef(
    new Map<
      string,
      {
        prompt: string;
        quotes: ReaderSelection[];
        images: ImageAttachment[];
        skill?: string;
      }
    >(),
  );
  const composerValue = useRef({ prompt, quotes, images, skill });
  composerValue.current = { prompt, quotes, images, skill };
  const composerKey = `${doc.id}:${currentSession?.id ?? ""}`;
  useEffect(() => {
    const saved = composerDrafts.current.get(composerKey);
    setPrompt(saved?.prompt ?? "");
    setQuotes(saved?.quotes ?? []);
    setImages(saved?.images ?? []);
    setSkill(saved?.skill);
    return () => {
      composerDrafts.current.set(composerKey, composerValue.current);
    };
  }, [composerKey]);
  const addQuote = () => {
    if (selection) {
      setQuotes((items) => [...items, selection].slice(-6));
      setRight(true);
      setRightTab("ai");
      adapter?.clearSelection();
      setSelection(null);
    }
  };
  const send = async (
    question = prompt,
    selected = quotes,
    useSection = false,
    attachments = images,
    directImage = false,
  ) => {
    if (abort.current || session.getSnapshot().busy || aiModelSaving) return;
    if (!provider) {
      toast.info("请先在设置中配置 AI");
      onSettings();
      return;
    }
    if (!question.trim() && attachments.length)
      question = "解释一下这张图或公式。";
    if (!question.trim()) return;
    if (!session.getSnapshot().loaded) {
      toast.error("对话还没加载好，请重试。");
      return;
    }
    setSending(true);
    setRight(true);
    setRightTab("ai");
    const controller = new AbortController();
    abort.current = controller;
    const serial = ++sendSerial.current;
    try {
      const captured = await readingContext(
        adapter,
        selected,
        useSection,
        attachments.length > 0,
      );
      const { context } = captured;
      if (controller.signal.aborted) return;
      if (!directImage) {
        setPrompt("");
        setSkill((current) => (current === skill ? undefined : current));
      }
      await session.send({
        provider,
        bindingVersion: chatSessions.bindingVersion,
        prompt: question,
        skill: directImage ? undefined : skill,
        context,
        references: captured.references,
        readingLocation: captured.readingLocation,
        attachments,
      });
      if (serial !== sendSerial.current) return;
      const answer = session.getSnapshot().pending;
      if (
        !directImage &&
        ["saved", "syncing"].includes(
          session.getSnapshot().pending?.phase || "",
        )
      ) {
        setQuotes([]);
        setImages((current) =>
          current.filter(
            (image) => !attachments.some((sent) => sent.id === image.id),
          ),
        );
      }
      return answer?.phase === "saved" ? answer.savedId : undefined;
    } catch (e) {
      if (serial === sendSerial.current && (e as Error).name !== "AbortError")
        toast.error((e as Error).message);
    } finally {
      if (serial === sendSerial.current) {
        setSending(false);
        abort.current = null;
      }
    }
  };
  // Bind the sidebar command to the rendered question, never to a later click-time snapshot.
  const userMessageId = useSyncExternalStore(
    session.subscribe,
    () => session.getSnapshot().pending?.input.userMessageId,
  );
  const regenerate = async () => {
    if (
      !userMessageId ||
      session.documentId !== doc.id ||
      session.sessionId !== currentSession?.id
    )
      return;
    const current = useReaderStore.getState();
    if (abort.current || session.getSnapshot().busy || current.aiModelSaving)
      return;
    if (!provider) {
      onSettings();
      return;
    }
    const serial = ++sendSerial.current;
    setSending(true);
    try {
      await session.regenerate(
        userMessageId,
        provider,
        chatSessions.bindingVersion,
      );
    } catch (error) {
      if (serial === sendSerial.current) toast.error((error as Error).message);
    } finally {
      if (serial === sendSerial.current) setSending(false);
    }
  };
  return {
    prompt,
    setPrompt,
    skill,
    setSkill,
    quotes,
    setQuotes,
    images,
    setImages,
    previewImage,
    setPreviewImage,
    renderPreviewImage,
    composeInput,
    composerKey,
    addQuote,
    send,
    regenerate,
  };
}
