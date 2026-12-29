import { refreshProcessing } from "../processing-center";
import { isEmptyReference } from "./blocks/presentation";
import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { TranslationStore, useTranslations } from "./useTranslations";

import type {
  Annotation,
  Document as ReaderDocument,
  PDFBlock,
  Processing,
  ReaderAdapter,
  ReaderTheme,
  SearchResult,
} from "@neoread/core";
import { isPDFPageDecoration } from "@neoread/core";
import { api } from "@neoread/api";

import { toast } from "sonner";

import { formulaNumbers } from "./formulaNumbers";

import { blockImageCache } from "./block-images";

import { figureNotes } from "../readers/figure-notes";

const empty = new TranslationStore();
export function useTranslationContent({
  processing,
  doc,
  active,
  blocks,
  theme,
  engine,
  searchResults,
  annotations,
}: {
  processing: Processing | undefined;
  doc: ReaderDocument;
  active: boolean;
  blocks: PDFBlock[];
  theme: ReaderTheme;
  engine: ReaderAdapter | undefined;
  searchResults: SearchResult[];
  annotations: Annotation[];
}) {
  const layoutRevision = processing?.layoutRevision;
  const { store: streamed, error } = useTranslations(
    doc.id,
    active,
    layoutRevision,
  );
  const [blockLayout, setBlockLayout] = useState({ blocks, layoutRevision });
  if (blockLayout.blocks !== blocks) setBlockLayout({ blocks, layoutRevision });
  const store =
    blockLayout.layoutRevision === layoutRevision ? streamed : empty;
  const { byId, translations, version } = store;
  const equationNumbers = useMemo(() => formulaNumbers(blocks), [blocks]);
  const imageTheme = `${theme.mode}:${theme.pdfDarkContrast ?? "soft"}`;
  const [imageCache, setImageCache] = useState<{
    theme: string;
    cache: ReturnType<typeof blockImageCache>;
  }>();
  useLayoutEffect(() => {
    if (!engine?.renderBlockImage) return;
    const imageThemeSnapshot = { ...theme };
    const cache = blockImageCache((id, signal, width) =>
      engine.renderBlockImage!(id, signal, width, imageThemeSnapshot),
    );
    setImageCache({ theme: imageTheme, cache });
    return () => cache.dispose();
  }, [engine, blocks, imageTheme]);
  const blockImages =
    imageCache?.theme === imageTheme ? imageCache.cache : undefined;
  const imageKey = `${imageTheme}:${blockImages ? "ready" : "pending"}`;
  const visibleBlocks = useMemo(
    () =>
      blocks.filter(
        (b) =>
          !isPDFPageDecoration(b) &&
          !isEmptyReference(b) &&
          !equationNumbers.pairedIds.has(b.id),
      ),
    [blocks, equationNumbers],
  );
  const searchBlockIds = useMemo(
    () => [
      ...new Set(
        searchResults
          .map((result) => result.blockId)
          .filter((id): id is string => !!id),
      ),
    ],
    [searchResults],
  );
  const searchHits = useMemo(() => new Set(searchBlockIds), [searchBlockIds]);
  // Paragraphs whose current translation carries a saved translation mark.
  const annotatedIds = useMemo(() => {
    const hashes = new Map<string, Set<string>>();
    for (const annotation of annotations) {
      const mark = annotation.location.translation;
      if (!mark) continue;
      for (const range of mark.ranges ?? [mark]) {
        if (!range.sentenceIndexes.length) continue;
        let set = hashes.get(range.blockId);
        if (!set) hashes.set(range.blockId, (set = new Set()));
        set.add(range.sourceHash);
      }
    }
    return {
      has(id: string) {
        const row = byId.get(id);
        return !!row && !!hashes.get(id)?.has(row.sourceHash);
      },
    };
  }, [annotations, byId]);
  const figures = useMemo(
    () => figureNotes(annotations, blocks),
    [annotations, blocks],
  );
  useEffect(() => {
    engine?.setSearchBlocks?.(searchBlockIds);
  }, [engine, searchBlockIds]);
  const translate = async (blockId: string, convert = false) => {
    try {
      if (convert) await api.convert(doc.id, blockId);
      else await api.translate(doc.id, blockId, true);
      void refreshProcessing();
    } catch (e) {
      toast.error((e as Error).message);
    }
  };

  return {
    store,
    version,
    error,
    translations,
    byId,
    equationNumbers,
    blockImages,
    imageKey,
    visibleBlocks,
    searchHits,
    annotatedIds,
    figures,
    translate,
  };
}
