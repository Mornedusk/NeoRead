import { useReadingFocus } from "./useReadingFocus";
import { useShortcut } from "../shortcuts/shortcuts";

import { useEffect, useMemo, useRef, useState } from "react";

import { ChevronLeft, ChevronRight } from "lucide-react";

import {
  type Annotation,
  type Document as ReaderDocument,
  type DocumentLocation,
  type ReaderAdapter,
  type TOCItem,
  type ReaderTheme,
  type LinkPreview,
} from "@neoread/core";

import { Input } from "@neoread/ui/components/input";

import { toast } from "sonner";

import { ReferenceNavigation } from "../reference-navigation";

import { useReaderStore } from "../store";
import { scheduleProgress } from "../progress";
import { pdfModeLocation, savePDFProgress } from "../pdf-progress";

import { IconButton } from "./IconButton";
import type { useAnnotationState } from "./useAnnotationState";
import type { useReaderPanels } from "./useReaderPanels";
export function useReaderNavigation({
  annotationState,
  readerPanels,
  adapter,
  doc,
  theme,
  active,
  linkTarget,
}: {
  annotationState: ReturnType<typeof useAnnotationState>;
  readerPanels: ReturnType<typeof useReaderPanels>;
  adapter: ReaderAdapter | undefined;
  doc: ReaderDocument;
  theme: ReaderTheme;
  active: boolean;
  linkTarget: ReturnType<typeof useReaderStore.getState>["linkTarget"];
}) {
  const {
    annotationsLoaded,
    annotations,
    translationSelection,
    setTranslationSelection,
  } = annotationState;
  const { setRight, setRightTab } = readerPanels;
  const renderBlockImage = useMemo(
    () => adapter?.renderBlockImage?.bind(adapter),
    [adapter],
  );
  const referenceNavigation = useMemo(
    () => (adapter ? new ReferenceNavigation(adapter) : undefined),
    [adapter],
  );
  const [returnLocation, setReturnLocation] = useState<DocumentLocation>();
  const [linkPreview, setLinkPreview] = useState<LinkPreview | null>(null);
  const navigationRef = useRef(referenceNavigation);
  navigationRef.current = referenceNavigation;
  const [referenceBusy, setReferenceBusy] = useState(false);
  const visitReference = async (target: DocumentLocation, text: string) => {
    if (!adapter || !referenceNavigation || referenceNavigation.busy) return;
    setReferenceBusy(true);
    try {
      await referenceNavigation.visit(target, async (location) => {
        if (!(await adapter.focusReference?.(location, text)))
          await adapter.goTo(location);
      });
      setReturnLocation(referenceNavigation.origin);
    } finally {
      setReferenceBusy(false);
    }
  };
  const returnFromReference = async () => {
    if (!referenceNavigation) return;
    setReferenceBusy(true);
    try {
      await referenceNavigation.back();
      setReturnLocation(referenceNavigation.origin);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setReferenceBusy(false);
    }
  };
  const [toc, setTOC] = useState<TOCItem[]>([]);
  useEffect(() => setTOC([]), [doc.id]);
  const [location, setLocation] = useState<DocumentLocation | undefined>(
    pdfModeLocation(doc.progress, theme.textReflow === true),
  );
  const pdfProgress = useRef(doc.progress);
  const focusPage = useReadingFocus(active ? doc.id : "", pdfProgress);
  // Save every anchor, but publish only the latest viewport to the outline
  // and page field. A fast drag can cross many paragraphs in a single page.
  const displayTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  // Background tabs keep their scroll position; only a PDF reflow switch made
  // in another tab moves this reader to the other view's saved position.
  const hiddenReflow = useRef<boolean | null>(null);
  useEffect(() => {
    const reflow = theme.textReflow === true;
    if (!active) {
      hiddenReflow.current ??= reflow;
      return;
    }
    const changed =
      hiddenReflow.current !== null && hiddenReflow.current !== reflow;
    hiddenReflow.current = null;
    if (!changed || !adapter) return;
    const position = pdfModeLocation(pdfProgress.current, reflow);
    if (position)
      void adapter.goTo(position).catch((e) => toast.error(e.message));
  }, [active, adapter, doc.type, theme.textReflow]);
  const [pageInput, setPageInput] = useState("");
  useEffect(() => {
    const position = pdfModeLocation(
      pdfProgress.current,
      theme.textReflow === true,
    );
    setLocation(position);
    setPageInput(String(position?.page ?? 1));
    return () => {
      clearTimeout(displayTimer.current);
      displayTimer.current = undefined;
    };
  }, [doc.id, theme.textReflow]);
  useShortcut(
    "returnLocation",
    () => {
      if (returnLocation && !referenceBusy) void returnFromReference();
    },
    active && !!returnLocation,
  );
  const move = (next: DocumentLocation) => {
    void adapter?.goTo(next).catch((e) => toast.error(e.message));
  };
  const focusAnnotation = (annotation: Annotation) => {
    // Jump directly without focusing a block.
    const go = adapter?.jumpToAnnotation
      ? adapter.jumpToAnnotation(annotation.location)
      : adapter?.goTo(annotation.location);
    void go?.catch((e) => toast.error(e.message));
  };
  useEffect(() => {
    // Follow a neoread:// link once the reader and annotations are ready.
    if (
      linkTarget?.id !== doc.id ||
      !adapter ||
      (linkTarget.annotation && !annotationsLoaded)
    )
      return;
    useReaderStore.getState().setLinkTarget(null);
    if (linkTarget.annotation) {
      const target = annotations.find((a) => a.id === linkTarget.annotation);
      if (target) {
        focusAnnotation(target);
        setRight(true);
        setRightTab("notes");
      } else toast.info("这条批注已不存在，已打开文档");
    } else if (linkTarget.location?.type === doc.type) {
      const position = linkTarget.location;
      void (
        adapter.focusLocation
          ? adapter.focusLocation(position)
          : adapter.goTo(position)
      ).catch(() => toast.info("已打开文档，但没找到对应的原文位置"));
    } else if (linkTarget.page)
      void adapter
        .goTo({ type: "pdf", page: linkTarget.page })
        .catch((e) => toast.error(e.message));
  }, [linkTarget, adapter, annotationsLoaded, annotations, doc.id]);
  const saveLocation = (next: DocumentLocation, percent: number) => {
    if (!active) return;
    if (translationSelection) setTranslationSelection(null);
    pdfProgress.current = savePDFProgress(next);
    focusPage(next.page);
    if (displayTimer.current === undefined) {
      displayTimer.current = setTimeout(() => {
        displayTimer.current = undefined;
        const latest = pdfModeLocation(
          pdfProgress.current,
          theme.textReflow === true,
        );
        setLocation(latest);
        // An in-flight scroll update must not overwrite a page typed meanwhile.
        setPageInput((value) =>
          value === pageInput ? String(latest?.page ?? 1) : value,
        );
      }, 120);
    }
    if (navigationRef.current?.settle()) setReturnLocation(undefined);
    scheduleProgress(
      doc.id,
      {
        progress: pdfProgress.current,
        percentage: percent,
      },
      (e) => toast.error(e.message),
    );
  };
  const pageNavigation = useMemo(
    () => (
      <div className="page-navigation">
        <IconButton
          label="上一页"
          onClick={() =>
            void adapter?.previous().catch((e) => toast.error(e.message))
          }
        >
          <ChevronLeft />
        </IconButton>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const page = Number(pageInput);
            if (Number.isInteger(page) && page > 0) move({ type: "pdf", page });
          }}
        >
          <Input
            aria-label="跳转 PDF 页码"
            value={pageInput}
            onChange={(e) => setPageInput(e.target.value)}
            className="h-7 w-14 text-center"
          />
        </form>
        <IconButton
          label="下一页"
          onClick={() =>
            void adapter?.next().catch((e) => toast.error(e.message))
          }
        >
          <ChevronRight />
        </IconButton>
      </div>
    ),
    [adapter, pageInput],
  );
  return {
    renderBlockImage,
    returnLocation,
    setReturnLocation,
    linkPreview,
    setLinkPreview,
    navigationRef,
    referenceBusy,
    visitReference,
    returnFromReference,
    toc,
    setTOC,
    location,
    move,
    focusAnnotation,
    saveLocation,
    pageNavigation,
  };
}
