import { pdfSourceRanges } from "../readers/pdf-source-ranges";
import { blockTextCoordinates } from "./formula-coordinates";
import type {
  Annotation,
  PDFBlock,
  ReaderEvents,
  SearchResult,
  TranslationBlock,
} from "@neoread/core";
import { translatedAnnotationRanges } from "./annotations";
import { pdfSourceMarkRanges, pdfSourceVisible } from "./pdf-source-marks";
import type { AnnotationRange } from "./annotation-hover";
import { searchRanges } from "./search-ranges";

export interface MarkData {
  store: import("./useTranslations").TranslationStore;
  version: number;
  blocks: PDFBlock[];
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
export class ReadingMarkIndex {
  private byBlock = new Map<string, Annotation[]>();
  private byPage = new Map<number, Annotation[]>();
  private hits = new Map<string, SearchResult[]>();
  private layers = new Map<HTMLElement, number>();
  private mounted = new Set<string>();
  readonly noted = new Set<string>();
  private blocks = new Map<string, PDFBlock>();
  private pages = new Map<number, PDFBlock[]>();
  marks: AnnotationRange[] = [];
  visible: Annotation[] = [];
  private saved = new Map<Annotation, AnnotationRange[]>();
  private changed = new Set<string>();
  private changedPages = new Set<number>();
  private pdfPane: HTMLElement | null;
  private previous?: MarkData;
  constructor(
    private host: HTMLElement,
    private rows: ReadonlyMap<string, HTMLElement>,
  ) {
    for (const layer of host.querySelectorAll<HTMLElement>(".textLayer"))
      this.trackLayer(layer);
    this.pdfPane = host.querySelector(".translation-source");
  }
  invalidate(id: string, source: boolean) {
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
  }
  update(data: MarkData) {
    if (this.previous?.blocks !== data.blocks) {
      this.blocks = new Map(data.blocks.map((block) => [block.id, block]));
      this.pages.clear();
      for (const block of data.blocks) {
        if (!this.pages.has(block.page)) this.pages.set(block.page, []);
        this.pages.get(block.page)!.push(block);
      }
      this.saved.clear();
    }
    if (this.previous?.store !== data.store) this.saved.clear();
    else if (this.previous.version === data.version - 1) {
      for (const id of data.store.changed) this.invalidate(id, true);
    } else if (this.previous.version !== data.version) this.saved.clear();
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
          for (const part of translation.ranges)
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
    this.visible = [...visible];
    this.marks = this.visible.flatMap((annotation) => {
      const marks = this.resolve(annotation, data.store.byId);
      saved.set(annotation, marks);
      return marks;
    });
    this.saved = saved;
    this.changed.clear();
    this.changedPages.clear();
  }
  private resolve(
    annotation: Annotation,
    translations: ReadonlyMap<string, TranslationBlock>,
  ) {
    const { translation, sourceAnchors, page } = annotation.location;
    const cached = this.saved.get(annotation);
    const translatedChanged =
      translation &&
      translation.ranges.some((part) => this.changed.has(part.blockId));
    const sourceChanged = sourceAnchors?.length
      ? sourceAnchors.some((part) => this.changedPages.has(part.page))
      : !translation && this.changedPages.has(page);
    if (cached && !translatedChanged && !sourceChanged) return cached;
    const marks = translatedAnnotationRanges(
      this.rows,
      annotation,
      translations,
    );
    if (translation && !sourceAnchors?.length) return marks;
    const candidates = sourceAnchors?.length
      ? [...new Set(sourceAnchors.map((part) => part.page))].flatMap(
          (page) => this.pages.get(page) ?? [],
        )
      : (this.pages.get(page) ?? []);
    for (const range of pdfSourceMarkRanges(
      annotation,
      candidates,
      this.rows,
      pdfSourceVisible(this.host, this.pdfPane) ? this.layers : new Map(),
      translations,
    ))
      marks.push({ annotation, range });
    return marks;
  }
  search({ searchQuery }: MarkData) {
    const query = searchQuery.trim().toLocaleLowerCase(),
      ranges: Range[] = [];
    if (!query) return ranges;
    const native = pdfSourceVisible(this.host, this.pdfPane);
    for (const id of this.mounted)
      for (const { side } of this.hits.get(id) ?? []) {
        const el = this.rows
          .get(id)
          ?.querySelector<HTMLElement>(
            side === "translation"
              ? "[data-translation-block]"
              : "[data-reflow-source]",
          );
        if (el) {
          const p = blockTextCoordinates(el),
            text = p.text.toLocaleLowerCase();
          for (
            let i = text.indexOf(query);
            i >= 0;
            i = text.indexOf(query, i + query.length)
          )
            ranges.push(...p.restore(i, i + query.length));
        }
        const block = this.blocks.get(id);
        if (native && side === "source" && block)
          for (const [layer, page] of this.layers)
            if (page === block.page)
              ranges.push(
                ...searchRanges(
                  pdfSourceRanges(layer, block, { source: block.text }),
                  query,
                ),
              );
      }
    return ranges;
  }
}
