import { blockAsset } from "../block-content";
import {
  nativeTranslation,
  readingTranslation,
  segmentSentences,
  sentenceNodes,
  sentenceText,
} from "./reflow";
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
import { pdfSourceMarkRanges, pdfSourceVisible } from "./pdf-source-marks";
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

function add<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const values = map.get(key);
  if (values) values.push(value);
  else map.set(key, [value]);
}
export class SentenceIndex {
  private byBlock = new Map<string, Annotation[]>();
  private byPage = new Map<number, Annotation[]>();
  private hits = new Map<string, SearchResult[]>();
  private layers = new Map<HTMLElement, number>();
  private mounted = new Set<string>();
  readonly noted = new Set<string>();
  blocks = new Map<string, PDFBlock>();
  pages = new Map<number, PDFBlock[]>();
  translations = new Map<string, TranslationBlock>();
  marks: AnnotationRange[] = [];
  private pdf = new Map<string, Map<number, Range[]>>();
  private saved = new Map<Annotation, AnnotationRange[]>();
  private changed = new Set<string>();
  private changedPages = new Set<number>();
  private dom: SentenceDOM;
  private pdfPane: HTMLElement | null;
  private detach: () => void;
  private previous?: MarkData;
  constructor(
    private host: HTMLElement,
    private engine: ReaderAdapter,
    private rows: ReadonlyMap<string, HTMLElement>,
  ) {
    for (const layer of host.querySelectorAll<HTMLElement>(".textLayer"))
      this.trackLayer(layer);
    this.pdfPane = host.querySelector(".translation-source");
    this.dom = new SentenceDOM(rows);
    this.detach = this.dom.mount(host);
  }
  destroy() {
    this.detach();
  }
  invalidate(id: string, source: boolean) {
    this.dom.invalidate(id);
    if (source) this.pdf.delete(id);
    this.changed.add(id);
    const page = this.blocks.get(id)?.page;
    if (source && page !== undefined) this.changedPages.add(page);
  }
  trackLayer(layer: HTMLElement) {
    const page = Number(
      layer.closest<HTMLElement>("[data-page-number]")?.dataset.pageNumber,
    );
    if (page && this.host.contains(layer)) this.layers.set(layer, page);
    else this.layers.delete(layer);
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
      this.previous?.blocks === data.blocks &&
      data.store &&
      this.previous?.store === data.store &&
      this.previous.version === data.store.version - 1
    ) {
      for (const id of data.store.changed) {
        const row = readingTranslation(
          this.blocks.get(id),
          data.store.byId.get(id),
        );
        if (row?.status === "complete") this.translations.set(id, row);
        else this.translations.delete(id);
        this.changed.add(id);
        this.pdf.delete(id);
      }
    } else if (
      this.previous?.blocks !== data.blocks ||
      this.previous?.translations !== data.translations ||
      this.previous.version !== data.version
    ) {
      const next = completedTranslations(data.translations);
      for (const [id, row] of next)
        next.set(id, readingTranslation(this.blocks.get(id), row)!);
      for (const [id, block] of this.translations)
        if (next.get(id) !== block) this.changed.add(id);
      for (const [id, block] of next)
        if (this.translations.get(id) !== block) this.changed.add(id);
      for (const id of this.changed) this.pdf.delete(id);
      this.translations = next;
    }
    if (
      this.previous?.annotations !== data.annotations ||
      this.previous?.blocks !== data.blocks
    ) {
      this.byBlock.clear();
      this.byPage.clear();
      this.noted.clear();
      for (const annotation of data.annotations) {
        if (annotation.note?.trim()) this.noted.add(annotation.id);
        const { translation, sourceAnchors, page } = annotation.location;
        if (translation)
          for (const part of translation.ranges ?? [translation])
            add(this.byBlock, part.blockId, annotation);
        if (sourceAnchors?.length)
          for (const part of sourceAnchors) {
            if (this.blocks.has(part.blockId))
              add(this.byBlock, part.blockId, annotation);
            else add(this.byPage, part.page, annotation);
          }
        else if (!translation) add(this.byPage, page, annotation);
      }
    }
    if (this.previous?.searchResults !== data.searchResults) {
      this.hits.clear();
      const found = new Set<string>();
      for (const hit of data.searchResults) {
        const { blockId, side } = hit;
        if (!blockId || !side) continue;
        const key = blockId + ":" + side;
        if (found.has(key)) continue;
        found.add(key);
        add(this.hits, blockId, hit);
      }
    }
    this.mounted = new Set(this.rows.keys());
    const pages = new Set(this.layers.values());
    for (const page of pages)
      for (const block of this.pages.get(page) ?? [])
        this.mounted.add(block.id);
    const visible = new Set<Annotation>();
    for (const id of this.mounted) {
      for (const annotation of this.byBlock.get(id) ?? [])
        visible.add(annotation);
      const block = this.blocks.get(id);
      if (block) pages.add(block.page);
    }
    for (const page of pages)
      for (const annotation of this.byPage.get(page) ?? [])
        visible.add(annotation);
    this.previous = data;
    const saved = new Map<Annotation, AnnotationRange[]>();
    this.marks = [...visible].flatMap((annotation) => {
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
      pdfSourceVisible(this.host, this.pdfPane),
    ))
      marks.push({ annotation, range });
    return marks;
  }
  // Both panes must use the same split while the translation is pending.
  hoverSource(id: string) {
    const row = this.translations.get(id);
    if (row?.sentences.length) return row;
    const block = this.blocks.get(id);
    if (!block) return;
    const source = this.dom.source(id);
    if (!source && (blockAsset(block) || (!block.toc && !block.text))) return;
    return {
      blockId: id,
      sourceHash: "",
      status: "complete" as const,
      sentences: source
        ? sentenceNodes(source).map((node) => ({
            source: sentenceText(node),
            target: "",
          }))
        : segmentSentences(block.toc?.title ?? block.text),
    };
  }
  private projected(t: TranslationBlock) {
    const block = this.blocks.get(t.blockId);
    return nativeTranslation(block?.toc?.title ?? block?.text ?? "", t);
  }
  linkedTargets(t: TranslationBlock, i: number) {
    return this.dom.ranges(
      t.blockId,
      "target",
      this.projected(t) ? i : undefined,
    );
  }
  sourceRanges = (t: TranslationBlock, i: number) => {
    const native = this.projected(t);
    const index = native ? i : undefined;
    const source = this.dom.source(t.blockId);
    const rendered = source ? this.dom.ranges(t.blockId, "source", index) : [];
    // In parallel mode an untranslated OCR row and the PDF are both visible.
    if (source && !pdfSourceVisible(this.host, this.pdfPane)) return rendered;
    let sentences = this.pdf.get(t.blockId);
    if (!sentences) this.pdf.set(t.blockId, (sentences = new Map()));
    const key = index ?? -1;
    if (!sentences.has(key)) {
      const passage = native
        ? sourcePassage(native, i)
        : {
            blockId: t.blockId,
            sources: [this.blocks.get(t.blockId)?.text ?? ""],
          };
      sentences.set(key, this.engine.sentenceRanges?.([passage]) ?? []);
    }
    const pdf = sentences.get(key)!;
    return source ? [...rendered, ...pdf] : pdf;
  };
  targetRanges = (id: string, i: number) => this.dom.ranges(id, "target", i);

  search({ searchQuery }: MarkData) {
    const query = searchQuery.trim().toLocaleLowerCase();
    const ranges: Range[] = [];
    if (!query) return ranges;
    for (const id of this.mounted)
      for (const { blockId, side } of this.hits.get(id) ?? []) {
        if (!blockId || !side) continue;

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
                { blockId, sources: [block.toc?.title ?? block.text] },
              ]) ?? []);
          ranges.push(...searchRanges(source, query));
        }
      }
    return ranges;
  }
}
