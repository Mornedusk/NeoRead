import type { PDFBlock, TranslationBlock } from "@neoread/core";
import { blockTextCoordinates } from "./formula-coordinates";
import { clipRange } from "./dom-ranges";
import {
  defaultPolicy,
  resolveBlockPresentation,
  type BlockPolicy,
} from "./blocks/presentation";

type Part = {
  block: PDFBlock;
  span?: { start: number; end: number; rendered: string };
  text: string;
};
export type LogicalSelection = {
  source: Part[];
  target: Part[];
  text: string;
  crossesRows: boolean;
};

// Only the two partial rows require a DOM Range. Interior rows are resolved
// from the presentation policy, regardless of which overscan rows survive.
export function logicalSelection(
  host: HTMLElement,
  range: Range,
  blocks: PDFBlock[],
  translations: ReadonlyMap<string, TranslationBlock>,
  policy: BlockPolicy = { ...defaultPolicy, reflow: true },
): LogicalSelection {
  const result: LogicalSelection = {
    source: [],
    target: [],
    text: "",
    crossesRows: false,
  };
  const roots = Array.from(
    host.querySelectorAll<HTMLElement>(
      "[data-reader-row],[data-reflow-source],[data-translation-block]",
    ),
  ).filter((node) => range.intersectsNode(node));
  const id = (el: HTMLElement) =>
    el.dataset.readerRow ??
    el.dataset.reflowSource ??
    el.dataset.translationBlock;
  if (!roots.length) return result;
  const first = id(roots[0]),
    last = id(roots[roots.length - 1]);
  const start = blocks.findIndex((block) => block.id === first);
  const end = blocks.findIndex((block) => block.id === last);
  if (start < 0 || end < start) return result;
  result.crossesRows = end > start;
  const parts: string[] = [];
  for (let i = start; i <= end; i++) {
    const block = blocks[i];
    if (i === start || i === end) {
      const edges = roots.filter((el) => id(el) === block.id);
      const row = edges.find((el) => el.hasAttribute("data-reader-row"));
      for (const node of edges) {
        const side = node.hasAttribute("data-reflow-source")
          ? "source"
          : node.hasAttribute("data-translation-block")
            ? "target"
            : undefined;
        if (!side) continue;
        const coordinates = blockTextCoordinates(node);
        const selected = coordinates.project(clipRange(node, range));
        if (!selected) continue;
        const { start, end, quote } = selected;
        result[side].push({
          block,
          text: quote,
          span: { start, end, rendered: coordinates.text },
        });
        const page = node.closest(".toc-row")?.querySelector(".toc-page");
        parts.push(
          quote +
            (page && range.intersectsNode(page)
              ? clipRange(page, range).toString()
              : ""),
        );
      }
      if (row && !edges.some((n) => n !== row)) {
        const selected = blockTextCoordinates(row).project(
          clipRange(row, range),
        );
        if (selected) parts.push(selected.quote);
      }
      continue;
    }
    const withPage = (text: string) =>
      block.toc ? text + " " + block.toc.page : text;
    const translation = translations.get(block.id);
    const view = resolveBlockPresentation(block, translation, policy);
    if (view.kind === "formula" && !view.original && view.latex)
      parts.push(view.latex);
    if (view.tableMarkdown) parts.push(view.tableMarkdown);
    if (
      (view.kind === "reference" ||
        view.kind === "algorithm" ||
        view.kind === "original") &&
      !view.image
    )
      parts.push(block.text);
    if (view.source) {
      const text = view.source;
      result.source.push({ block, text });
      parts.push(withPage(text));
    }
    if (view.target?.text) {
      const text = view.target.text;
      result.target.push({ block, text });
      parts.push(withPage(text));
    }
  }
  result.text = parts.filter(Boolean).join("\n\n");
  return result;
}
