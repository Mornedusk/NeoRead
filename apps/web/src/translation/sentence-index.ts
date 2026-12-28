import type {
  Annotation,
  PDFBlock,
  ReaderAdapter,
  ReaderEvents,
  SearchResult,
  TranslationBlock,
} from "@neoread/core";
import { SentenceDOM } from "./sentence-dom";
import { completedTranslations, sourcePassage } from "./sentence-links";
import { translatedAnnotationRanges } from "./annotations";
import { pdfSourceMarkRanges } from "./pdf-source-marks";
import type { AnnotationRange } from "./annotation-hover";
import { searchRanges } from "./search-ranges";

export interface MarkData {
  store?: import("./useTranslations").TranslationStore;
  version?: number;
  blocks: PDFBlock[];
  translations: TranslationBlock[];
  annotations: Annotation[];
  events: ReaderEvents;
  searchQuery: string;
  searchResults: SearchResult[];
}

export class SentenceIndex {
  blocks = new Map<string, PDFBlock>();
  pages = new Map<number, PDFBlock[]>();
  translations = new Map<string, TranslationBlock>();
  marks: AnnotationRange[] = [];
  private pdf = new Map<string, Map<number, Range[]>>();
  private saved = new Map<Annotation, AnnotationRange[]>();
  private changed = new Set<string>();
  private changedPages = new Set<number>();
  private dom: SentenceDOM;
  private detach: () => void;
  private previous?: MarkData;
  constructor(
    private host: HTMLElement,
    private engine: ReaderAdapter,
    rows: ReadonlyMap<string, HTMLElement>,
  ) {
    this.dom = new SentenceDOM(rows);
    this.detach = this.dom.mount(host);
  }
  destroy() {
    this.detach();
  }
  invalidate(id: string, source: boolean) {
    this.dom.invalidate(id);
    this.changed.add(id);
    const page = this.blocks.get(id)?.page;
    if (source && page !== undefined) this.changedPages.add(page);
  }
  invalidatePDF(page: number) {
    this.changedPages.add(page);
    for (const block of this.pages.get(page) ?? []) this.pdf.delete(block.id);
  }
  update(data: MarkData) {
    if (this.previous?.blocks !== data.blocks) {
      this.blocks = new Map(data.blocks.map((block) => [block.id, block]));
      this.pages.clear();
      for (const block of data.blocks) {
        if (!this.pages.has(block.page)) this.pages.set(block.page, []);
        this.pages.get(block.page)!.push(block);
      }
      this.pdf.clear();
      this.saved.clear();
    }
    if (
      data.store &&
      this.previous?.store === data.store &&
      this.previous.version === data.store.version - 1
    ) {
      for (const id of data.store.changed) {
        const row = data.store.byId.get(id);
        if (row?.status === "complete") this.translations.set(id, row);
        else this.translations.delete(id);
        this.changed.add(id);
        this.pdf.delete(id);
      }
    } else if (
      this.previous?.translations !== data.translations ||
      this.previous.version !== data.version
    ) {
      const next = completedTranslations(data.translations);
      for (const [id, block] of this.translations)
        if (next.get(id) !== block) this.changed.add(id);
      for (const [id, block] of next)
        if (this.translations.get(id) !== block) this.changed.add(id);
      for (const id of this.changed) this.pdf.delete(id);
      this.translations = next;
    }
    this.previous = data;
    const saved = new Map<Annotation, AnnotationRange[]>();
    this.marks = data.annotations.flatMap((annotation) => {
      const marks = this.resolve(annotation);
      saved.set(annotation, marks);
      return marks;
    });
    this.saved = saved;
    this.changed.clear();
    this.changedPages.clear();
  }
  private resolve(annotation: Annotation) {
    const { translation, sourceAnchors, page } = annotation.location;
    const cached = this.saved.get(annotation);
    const translatedChanged =
      translation &&
      (translation.ranges ?? [translation]).some((part) =>
        this.changed.has(part.blockId),
      );
    const sourceChanged = sourceAnchors?.length
      ? sourceAnchors.some((part) => this.changedPages.has(part.page))
      : !translation && this.changedPages.has(page);
    if (cached && !translatedChanged && !sourceChanged) return cached;
    const marks = translatedAnnotationRanges(
      this.host,
      [annotation],
      this.translations,
    );
    const candidates = sourceAnchors?.length
      ? [...new Set(sourceAnchors.map((part) => part.page))].flatMap(
          (page) => this.pages.get(page) ?? [],
        )
      : (this.pages.get(page) ?? []);
    for (const range of pdfSourceMarkRanges(
      this.host,
      annotation,
      candidates,
      this.engine,
    ))
      marks.push({ annotation, range });
    return marks;
  }
  sourceRanges = (t: TranslationBlock, i: number) => {
    if (this.dom.source(t.blockId))
      return this.dom.ranges(t.blockId, "source", i);
    let sentences = this.pdf.get(t.blockId);
    if (!sentences) this.pdf.set(t.blockId, (sentences = new Map()));
    if (!sentences.has(i))
      sentences.set(
        i,
        this.engine.sentenceRanges?.([sourcePassage(t, i)]) ?? [],
      );
    return sentences.get(i)!;
  };
  targetRanges = (id: string, i: number) => this.dom.ranges(id, "target", i);

  search({ searchQuery, searchResults }: MarkData) {
    const query = searchQuery.trim().toLocaleLowerCase();
    const ranges: Range[] = [];
    if (!query) return ranges;
    const found = new Set<string>();
    for (const { blockId, side } of searchResults) {
      if (!blockId || !side) continue;
      const key = blockId + ":" + side;
      if (found.has(key)) continue;
      found.add(key);
      const block = this.blocks.get(blockId);
      if (!block) continue;
      const t = this.translations.get(blockId);
      if (t?.sentences.length) {
        t.sentences.forEach((sentence, i) => {
          const target = side === "translation";
          const text = target ? sentence.target : sentence.source;
          if (text.toLocaleLowerCase().includes(query))
            ranges.push(
              ...searchRanges(
                target
                  ? this.targetRanges(blockId, i)
                  : this.sourceRanges(t, i),
                query,
              ),
            );
        });
      } else if (side !== "translation") {
        const source = this.dom.source(blockId)
          ? this.dom.ranges(blockId, "source")
          : (this.engine.sentenceRanges?.([
              { blockId, sources: [block.text] },
            ]) ?? []);
        ranges.push(...searchRanges(source, query));
      }
    }
    return ranges;
  }
}
