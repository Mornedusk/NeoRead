import { useEffect, useMemo, useRef, useState } from "react";

import type {
  Document as ReaderDocument,
  PDFBlock,
  PDFReadingAnchor,
  Processing,
  ReaderAdapter,
  ReaderEvents,
  ReaderSelection,
  ReaderTheme,
  TOCItem,
} from "@neoread/core";

import type { NavigationToken } from "../readers/navigation-token";
import { ReadingSync } from "../readers/pdf-reading";

import { useSettledSourceFollow } from "./useSettledSourceFollow";

import { DeferredBlockFocus } from "../readers/deferred-block-focus";

import type { useTranslationContent } from "./useTranslationContent";
export function useReadingSession({
  translationContent,
  reflow,
  paneMode,
  active,
  mode,
  doc,
  blocks,
  events,
  theme,
  processing,
  sourceOnly,
}: {
  translationContent: ReturnType<typeof useTranslationContent>;
  reflow: boolean;
  paneMode: "source" | "parallel" | "translation";
  active: boolean;
  mode: "source" | "parallel" | "translation";
  doc: ReaderDocument;
  blocks: PDFBlock[];
  events: ReaderEvents;
  theme: ReaderTheme;
  processing: Processing | undefined;
  sourceOnly: boolean;
}) {
  const { translations } = translationContent;
  const rowNodes = useRef(new Map<string, HTMLElement>());
  const targetNode = (id: string) => rowNodes.current.get(id);
  const [syncEnabled, setSyncEnabled] = useState(true);
  const [focusedBlock, setFocusedBlock] = useState<string>();
  const deferredFocus = useMemo(() => new DeferredBlockFocus(), []);
  useEffect(() => {
    const cancel = () => deferredFocus.cancel();
    document.addEventListener("pointerdown", cancel, true);
    return () => {
      document.removeEventListener("pointerdown", cancel, true);
      deferredFocus.cancel();
    };
  }, [deferredFocus]);
  const previousPaneMode = useRef(paneMode);
  const sourceView = useRef<{
    anchor: PDFReadingAnchor | undefined;
    changedFrom?: "source" | "translation";
  }>(undefined);
  const sourceReturnToken = useRef<NavigationToken>(undefined);
  const syncEnabledRef = useRef(syncEnabled);
  syncEnabledRef.current = syncEnabled;
  const explicitFocus = useRef<{ token?: NavigationToken; moving: boolean }>({
    moving: false,
  });
  const root = useRef<HTMLDivElement>(null),
    pane = useRef<HTMLDivElement>(null),
    control = useRef(new ReadingSync()),
    side = useRef<"source" | "translation">("source"),
    reading = useRef<PDFReadingAnchor | undefined>(undefined);
  const settled = useSettledSourceFollow(
    active && mode === "parallel" && !reflow && syncEnabled
      ? doc.id
      : undefined,
  );
  const pendingRestore = useRef(true);
  const progressSeeded = useRef(false);
  const translationMotion = useRef<
    { token: NavigationToken; blockId: string } | undefined
  >(undefined);
  const pressedBlock = useRef<{ id: string; x: number; y: number } | undefined>(
    undefined,
  );
  const cancelTranslationMotion = () => {
    const motion = translationMotion.current;
    translationMotion.current = undefined;
    motion?.token.cancel();
  };
  const blockById = useMemo(
    () => new Map(blocks.map((block) => [block.id, block])),
    [blocks],
  );
  const snapshot = {
    blockById,
    mode,
    blocks,
    translations,
    translationById: translationContent.byId,
    events,
    theme,
    reflow,
    processing,
    sourceOnly,
  };
  const state = useRef(snapshot);
  state.current = snapshot;
  const selecting = useRef(false),
    // Input can move to the other pane before the origin reports a clear.
    selection = useRef<
      | { owner: "source"; value: ReaderSelection }
      | { owner: "translation"; value: ReaderSelection; scrollTop: number }
      | null
    >(null),
    scrollFrame = useRef(0);
  const facade = useRef<ReaderAdapter | undefined>(undefined);
  const outline = useMemo(() => ({ current: [] as TOCItem[] }), [doc.id]);
  // Wait for the saved paragraph before restoring reflow progress.
  const reflowRestored = useRef(false);
  return {
    rowNodes,
    targetNode,
    syncEnabled,
    setSyncEnabled,
    focusedBlock,
    setFocusedBlock,
    deferredFocus,
    previousPaneMode,
    sourceView,
    sourceReturnToken,
    syncEnabledRef,
    explicitFocus,
    root,
    pane,
    control,
    side,
    reading,
    settled,
    pendingRestore,
    progressSeeded,
    translationMotion,
    pressedBlock,
    cancelTranslationMotion,
    state,
    selecting,
    selection,
    scrollFrame,
    facade,
    outline,
    reflowRestored,
  };
}
