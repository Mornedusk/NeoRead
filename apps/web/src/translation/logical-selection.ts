import type { PDFBlock, TranslationBlock } from "@neoread/core";
import { texText } from "../chat/tex-text";
import { clipRange } from "./dom-ranges";
import {
  defaultPolicy,
  resolveBlockPresentation,
  type BlockPolicy,
} from "./blocks/presentation";
import { restoredSource } from "./reflow";

type Part = {
  block: PDFBlock;
  node?: HTMLElement;
  text: string;
  source?: string;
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
        const text = texText(clipRange(node, range)).trim();
        if (text) result[side].push({ block, node, text });
        if (!row && text) parts.push(text);
      }
      if (row) parts.push(texText(clipRange(row, range)).trim());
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
      const text = block.toc?.title ?? restoredSource(view.source, translation);
      result.source.push({ block, text, source: view.source });
      parts.push(withPage(text));
    }
    if (view.target?.sentences?.length) {
      const text = view.target.sentences.map((s) => s.target).join("");
      result.target.push({ block, text });
      parts.push(withPage(text));
    }
  }
  result.text = parts.filter(Boolean).join("\n\n");
  return result;
}
