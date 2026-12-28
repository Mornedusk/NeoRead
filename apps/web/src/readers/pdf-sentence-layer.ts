import { sentenceAnchor } from "@neoread/core";
import type {
  PDFBlock,
  PDFLocation,
  PDFPassage,
  PDFSentenceLink,
  TranslationBlock,
} from "@neoread/core";
import { sentenceTextRanges } from "./pdf-sentence-matching";
import { overlap, type Box } from "./pdf-reading";

const completed = new WeakMap<
  TranslationBlock[],
  Map<string, TranslationBlock>
>();
function completedById(items: TranslationBlock[]) {
  let index = completed.get(items);
  if (!index) {
    index = new Map();
    for (const item of items)
      if (item.status === "complete" && !index.has(item.blockId))
        index.set(item.blockId, item);
    completed.set(items, index);
  }
  return index;
}

/** Resolve passages against the live PDF.js text layer, including OCR spans. */
export class PDFSentenceLayer {
  private disposed = false;
  private linkedRanges: Range[] = [];
  private focus: PDFPassage[] = [];
  constructor(
    private pageBlocks: (page: number) => PDFBlock[],
    private block: (id: string) => PDFBlock | undefined,
    private pageNode: (page: number) => HTMLElement | undefined,
  ) {}
  select(passages: PDFPassage[]) {
    this.focus = passages;
    this.repaint();
  }
  destroy() {
    this.disposed = true;
    this.clearLinkedRanges();
  }
  sentenceRanges(passages: PDFPassage[]): Range[] {
    if (this.disposed) return [];
    return passages.flatMap((passage) => {
      const block = this.block(passage.blockId);
      const node = block && this.pageNode(block.page);
      if (!block || !node) return [];
      return this.domSentenceRanges(
        node,
        block,
        passage.sources,
        passage.sourceOffset,
      ).flatMap((range) => {
        // A cross-node Range includes PDF.js <br> nodes, whose highlight can
        // extend to the text-layer edge. Restrict every fragment to one text run.
        const walker = document.createTreeWalker(
          node.querySelector(".textLayer")!,
          NodeFilter.SHOW_TEXT,
        );
        const fragments: Range[] = [];
        let text: Node | null;
        while ((text = walker.nextNode())) {
          if (!range.intersectsNode(text)) continue;
          const start = text === range.startContainer ? range.startOffset : 0;
          const end =
            text === range.endContainer
              ? range.endOffset
              : (text.textContent?.length ?? 0);
          if (end <= start) continue;
          const fragment = document.createRange();
          fragment.setStart(text, start);
          fragment.setEnd(text, end);
          fragments.push(fragment);
        }
        return fragments;
      });
    });
  }
  private clearLinkedRanges() {
    const registry = typeof CSS !== "undefined" ? CSS.highlights : undefined;
    const highlight = registry?.get("neoread-linked-sentences");
    if (highlight) {
      for (const range of this.linkedRanges) highlight.delete(range);
      if (!highlight.size) registry!.delete("neoread-linked-sentences");
    }
    this.linkedRanges = [];
  }
  repaint() {
    this.clearLinkedRanges();
    if (
      this.disposed ||
      typeof Highlight === "undefined" ||
      typeof CSS === "undefined" ||
      !CSS.highlights
    )
      return;
    for (const passage of this.focus) {
      const block = this.block(passage.blockId);
      if (!block || !passage.sources.length) continue;
      const node = this.pageNode(block.page);
      if (!node) continue;
      this.linkedRanges.push(
        ...this.domSentenceRanges(
          node,
          block,
          passage.sources,
          passage.sourceOffset,
        ),
      );
    }
    if (!this.linkedRanges.length) return;
    const highlight =
      CSS.highlights.get("neoread-linked-sentences") ?? new Highlight();
    for (const range of this.linkedRanges) highlight.add(range);
    CSS.highlights.set("neoread-linked-sentences", highlight);
  }
  async matchSentences(
    location: PDFLocation,
    translations: TranslationBlock[],
  ): Promise<PDFSentenceLink[]> {
    const selection = location.rects ?? [],
      result: PDFSentenceLink[] = [];
    if (!selection.length) return result;
    const byId = completedById(translations);
    for (const block of this.pageBlocks(location.page)) {
      if (!selection.some((r) => overlap(r, block.bounds) > 0)) continue;
      const translation = byId.get(block.id);
      if (!translation) continue;
      const node = this.pageNode(block.page);
      let prefix = "",
        reliable = !!node;
      const indexes: number[] = [];
      for (const [i, sentence] of translation.sentences.entries()) {
        const boxes = node
          ? this.domSentenceBoxes(
              node,
              block,
              [sentenceAnchor(sentence)],
              prefix.replace(/[\s\u00ad]/g, "").length,
            )
          : [];
        prefix += sentenceAnchor(sentence);
        if (!boxes.length) {
          reliable = false;
          break;
        }
        if (boxes.some((b) => selection.some((r) => overlap(b, r) > 0)))
          indexes.push(i);
      }
      if (reliable && indexes.length) {
        result.push({ blockId: block.id, sentenceIndexes: indexes });
      } else {
        const normalize = (text: string) =>
          text.toLowerCase().replace(/[\s\u00ad]/g, "");
        const needle = normalize(location.quote ?? "");
        const joined = translation.sentences
          .map((s) => normalize(sentenceAnchor(s)))
          .join("");
        const start = needle ? joined.indexOf(needle) : -1;
        // Missing geometry must not associate the entire paragraph or a repeated phrase.
        if (start < 0 || joined.indexOf(needle, start + 1) >= 0) continue;
        let offset = 0;
        const matches = translation.sentences.flatMap((sentence, i) => {
          const end = offset + normalize(sentenceAnchor(sentence)).length;
          const overlaps = offset < start + needle.length && end > start;
          offset = end;
          return overlaps ? [i] : [];
        });
        if (matches.length)
          result.push({ blockId: block.id, sentenceIndexes: matches });
      }
    }
    return result;
  }
  domSentenceBoxes(
    node: HTMLElement,
    block: PDFBlock,
    sources: string[],
    startOffset = 0,
  ): Box[] {
    const page = node.getBoundingClientRect();
    return this.domSentenceRanges(node, block, sources, startOffset).flatMap(
      (range) =>
        Array.from(range.getClientRects())
          .filter((r) => r.width && r.height)
          .map((r) => ({
            x: (r.left - page.left) / page.width,
            y: (r.top - page.top) / page.height,
            width: r.width / page.width,
            height: r.height / page.height,
          })),
    );
  }
  private domSentenceRanges(
    node: HTMLElement,
    block: PDFBlock,
    sources: string[],
    startOffset = 0,
  ): Range[] {
    const page = node.getBoundingClientRect();
    if (!page.width) return [];
    // Expand Latin ligatures only; keep mathematical letters distinct.
    const expandLigatures = (value: string) =>
      value.replace(/[\ufb00-\ufb06]/g, (c) => c.normalize("NFKC"));
    const nodes: Array<{ node: Text; offset: number; group: number }> = [],
      chars: string[] = [];
    const walker = document.createTreeWalker(
      node.querySelector(".textLayer") ?? document.createElement("div"),
      NodeFilter.SHOW_TEXT,
    );
    let text: Node | null,
      group = 0;
    while ((text = walker.nextNode())) {
      const parent = text.parentElement,
        r = parent?.getBoundingClientRect();
      if (!r) {
        group++;
        continue;
      }
      const b = {
        x: (r.left - page.left) / page.width,
        y: (r.top - page.top) / page.height,
        width: r.width / page.width,
        height: r.height / page.height,
      };
      // Parser bounds can cut through a PDF.js line. Include one line of
      // vertical context; sentence text, not this box, determines the highlight.
      const region = {
        ...block.bounds,
        y: block.bounds.y - b.height,
        height: block.bounds.height + 2 * b.height,
      };
      if (overlap(b, region) / (b.width * b.height || 1) < 0.5) {
        group++;
        continue;
      }
      for (let i = 0; i < (text.textContent?.length ?? 0); i++) {
        const c = text.textContent![i];
        if (/[\s\u00ad]/.test(c)) continue;
        for (const char of expandLigatures(c.toLowerCase())) {
          chars.push(char);
          nodes.push({ node: text as Text, offset: i, group });
        }
      }
    }
    const joined = chars.join(""),
      ranges: Range[] = [];
    const normalize = (value: string) =>
      expandLigatures(value.toLowerCase().replace(/[\s\u00ad]/g, ""));
    for (const { start: i, end: cursor } of sentenceTextRanges(
      joined,
      normalize(block.text),
      sources.map(normalize),
      expandLigatures(
        block.text
          .toLowerCase()
          .replace(/[\s\u00ad]/g, "")
          .slice(0, startOffset),
      ).length,
    )) {
      // PDF DOM order can interleave columns. Never let a Range bridge text
      // nodes that were excluded from this paragraph during matching.
      for (let start = i; start < cursor;) {
        let end = start + 1;
        while (end < cursor && nodes[end].group === nodes[start].group) end++;
        const a = nodes[start],
          z = nodes[end - 1];
        const range = document.createRange();
        range.setStart(a.node, a.offset);
        range.setEnd(z.node, z.offset + 1);
        ranges.push(range);
        start = end;
      }
    }
    return ranges;
  }
}
