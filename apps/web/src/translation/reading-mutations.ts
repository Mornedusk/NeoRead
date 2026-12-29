import type { ReadingMarkIndex } from "./reading-mark-index";

const content = ".textLayer,[data-translation-block],[data-reflow-source]";
const controls =
  "button,.translation-block-actions,.block-actions,[data-block-action],[data-annotation-preview],.neoread-card-layer,.neoread-note-layer";
const elementOf = (node: Node) =>
  node instanceof Element ? node : node.parentElement;

// A row is a layout boundary, not a text boundary. Watch for whole roots
// arriving/leaving, and lazy Markdown or PDF.js edits inside existing roots.
export function observeReadingText(
  host: HTMLElement,
  index: ReadingMarkIndex,
  schedule: () => void,
) {
  const observer = new MutationObserver((records) => {
    const roots = new Set<HTMLElement>();
    const pages = new Set<number>();
    for (const record of records) {
      const element = elementOf(record.target);
      if (!element || element.closest(controls)) continue;
      const root = element.closest<HTMLElement>(content);
      const changes = [...record.addedNodes, ...record.removedNodes].filter(
        (node) => !(node instanceof Element && node.matches(controls)),
      );
      if (root) {
        if (record.type === "characterData" || changes.length) roots.add(root);
      } else {
        for (const node of changes) {
          if (!(node instanceof HTMLElement)) continue;
          if (node.matches(content)) roots.add(node);
          else
            for (const nested of node.querySelectorAll<HTMLElement>(content))
              roots.add(nested);
        }
      }
      // Removed text layers may already have lost their page parent.
      if (
        changes.some(
          (node) => node instanceof Element && node.matches(".textLayer"),
        )
      ) {
        const page = element.closest<HTMLElement>("[data-page-number]");
        if (page) pages.add(Number(page.dataset.pageNumber));
      }
    }
    if (!roots.size) return;
    for (const root of roots) {
      const id = root.dataset.translationBlock ?? root.dataset.reflowSource;
      if (id) index.invalidate(id, root.hasAttribute("data-reflow-source"));
      else {
        index.trackLayer(root);
        const page = root.closest<HTMLElement>("[data-page-number]");
        if (page) pages.add(Number(page.dataset.pageNumber));
      }
    }
    for (const page of pages) index.invalidatePDF(page);
    schedule();
  });
  observer.observe(host, {
    childList: true,
    subtree: true,
    characterData: true,
  });
  return observer;
}
