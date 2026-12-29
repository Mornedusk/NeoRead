import { resolveSourceSpan } from "../readers/pdf-source-ranges";
import { blockTextCoordinates } from "./formula-coordinates";
const name = "neoread-reference-flash";
export function quoteRange(element: HTMLElement, quote: string) {
  const p = blockTextCoordinates(element);
  const span = resolveSourceSpan(p.text, { source: quote });
  if (span) return p.restore(span.start, span.end)[0];
}
let clearCurrent: (() => void) | undefined;

/**
 * Briefly marks a followed chat reference in reflowed text, matching the PDF
 * pane's transient navigation highlight: the quoted text when found, otherwise
 * the whole source paragraph.
 */
export function flashReflowReference(
  host: HTMLElement,
  blockId: string,
  quote: string,
) {
  clearCurrent?.();
  const registry = typeof CSS !== "undefined" ? CSS.highlights : undefined;
  if (!registry || typeof Highlight === "undefined") return;
  const id = CSS.escape(blockId);
  const element =
    host.querySelector<HTMLElement>(`[data-reflow-source="${id}"]`) ??
    host.querySelector<HTMLElement>(`[data-reflow-block="${id}"]`);
  if (!element) return;
  let range = quoteRange(element, quote);
  if (!range) {
    range = element.ownerDocument.createRange();
    range.selectNodeContents(element);
  }
  const highlight = new Highlight(range);
  registry.set(name, highlight);
  const clear = () => {
    clearTimeout(timer);
    if (registry.get(name) === highlight) registry.delete(name);
    if (clearCurrent === clear) clearCurrent = undefined;
  };
  const timer = setTimeout(clear, 3000);
  clearCurrent = clear;
}
