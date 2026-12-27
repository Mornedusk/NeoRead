import { useMemo } from "react";

import { Crosshair } from "lucide-react";
import type {
  Document as ReaderDocument,
  PDFBlock,
  Processing,
  ReaderAdapter,
} from "@neoread/core";

import { api } from "@neoread/api";
import { Button } from "@neoread/ui/components/button";
import { Tabs, TabsList, TabsTrigger } from "@neoread/ui/components/tabs";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@neoread/ui/components/tooltip";

import { toast } from "sonner";

import { AssistanceControls } from "./AssistanceControls";
import { BookChapterControls } from "./BookChapterControls";
import { chapterRange, headingPages } from "./chapters";
import { useChapterTranslation } from "./chapterTranslation";

import type { ReadingMode } from "./reading-mode";

import type { useReadingSession } from "./useReadingSession";
import type { useReadingSync } from "./useReadingSync";
import type { useReadingPosition } from "./useReadingPosition";
import type { useTranslationContent } from "./useTranslationContent";
export function useReadingToolbar({
  readingSession,
  readingSync,
  readingPosition,
  translationContent,
  reflow,
  doc,
  engine,
  blocks,
  processing,
  active,
  sourceOnly,
  autoCenterHost,
  nativeLanguage,
  readingMode,
}: {
  readingSession: ReturnType<typeof useReadingSession>;
  readingSync: ReturnType<typeof useReadingSync>;
  readingPosition: ReturnType<typeof useReadingPosition>;
  translationContent: ReturnType<typeof useTranslationContent>;
  reflow: boolean;
  doc: ReaderDocument;
  engine: ReaderAdapter | undefined;
  blocks: PDFBlock[];
  processing: Processing | undefined;
  active: boolean;
  sourceOnly: boolean;
  autoCenterHost: HTMLElement | null | undefined;
  nativeLanguage: boolean;
  readingMode: ReadingMode;
}) {
  const { syncEnabled, outline } = readingSession;
  const { toggleSync, changeMode } = readingSync;
  const { chapterPage } = readingPosition;
  const { translations } = translationContent;
  const autoCenterButton = (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant={syncEnabled ? "default" : "outline"}
            size="icon-sm"
            aria-label={syncEnabled ? "关闭同步滚动" : "开启同步滚动"}
            aria-pressed={syncEnabled}
            disabled={reflow}
            onClick={toggleSync}
          />
        }
      >
        <Crosshair />
      </TooltipTrigger>
      <TooltipContent>
        {syncEnabled ? "关闭同步滚动" : "开启同步滚动"}
      </TooltipContent>
    </Tooltip>
  );
  const book = doc.byChapter;
  const pageCount =
    engine?.getPageCount?.() || Math.max(1, ...blocks.map((b) => b.page));
  const bookChapter = useMemo(
    () =>
      book
        ? chapterRange(
            outline.current,
            chapterPage,
            pageCount,
            headingPages(blocks),
          )
        : undefined,
    // The outline ref is filled when the engine becomes ready.
    [book, chapterPage, pageCount, blocks, engine],
  );
  const chapterRevision = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const t of translations)
      counts[t.status] = (counts[t.status] ?? 0) + 1;
    return Object.entries(counts).sort().join();
  }, [translations]);
  const {
    status: chapterStatus,
    stale: chapterStale,
    refresh: refreshChapter,
  } = useChapterTranslation(
    doc.id,
    bookChapter,
    `${processing?.updatedAt ?? ""}|${blocks.length}|${chapterRevision}`,
    active && book && !sourceOnly,
  );
  const toolbar = (
    <div className="translation-toolbar">
      {autoCenterHost === undefined && autoCenterButton}
      {book && !sourceOnly && !nativeLanguage && (
        <BookChapterControls
          documentId={doc.id}
          processing={processing}
          status={chapterStatus}
          stale={chapterStale}
          onRequest={async (retranslate = false) => {
            if (!bookChapter) return;
            const result = await api.translateRange(
              doc.id,
              bookChapter.fromPage,
              bookChapter.toPage,
              retranslate,
            );
            if (result.parsing) toast("正在识别本章，完成后开始翻译");
          }}
          onChange={refreshChapter}
        />
      )}
      {!book && (
        <AssistanceControls
          document={doc}
          processing={processing}
          showTranslation={!sourceOnly && !nativeLanguage}
        />
      )}
      <Tabs
        value={readingMode}
        onValueChange={(value) => changeMode(value as ReadingMode)}
      >
        <TabsList>
          <TabsTrigger value="source">原文</TabsTrigger>
          {!nativeLanguage && <TabsTrigger value="parallel">对照</TabsTrigger>}
          <TabsTrigger value="reflow">重排</TabsTrigger>
          {!nativeLanguage && (
            <TabsTrigger value="translation">译文</TabsTrigger>
          )}
        </TabsList>
      </Tabs>
    </div>
  );
  return { autoCenterButton, toolbar };
}
