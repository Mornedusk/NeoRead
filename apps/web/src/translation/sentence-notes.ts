import {
  noteAnchors,
  visibleIn,
  createNoteMarker,
  type NoteAnchorElement,
} from "../readers/note-anchors";
import { figureNoteAttribute } from "../readers/figure-notes";
import type { Annotation } from "@neoread/core";
import type { AnnotationRange as Mark } from "./annotation-hover";
export function sentenceNotes(host: HTMLElement, pane: HTMLElement | null) {
  const anchors = noteAnchors(host);
  const unmount = pane ? anchors.mount(pane) : undefined;
  const noted = new Map<string, Mark[]>();
  const badges = new Map<string, HTMLElement>();
  let markerRects = new WeakMap<Range, DOMRect>();
  // Noted text shows its card in the scroll pane it sits in: on the PDF
  // page at the end of its text-layer range (marks made in reflowed text
  // keep paragraph anchors, not page rectangles); in reflowed and translated
  // text above the first line, at the paragraph's right edge.
  const elementOf = (node: Node) =>
    node instanceof Element ? node : node.parentElement;
  const paintedRects = (range: Range | undefined) =>
    Array.from(range?.getClientRects() ?? []).filter(
      (r) => r.width > 0 && r.height > 0,
    );
  const lastRect = (range: Range | undefined) => paintedRects(range).at(-1);
  const firstRect = (range: Range | undefined) => paintedRects(range)[0];
  const live = (
    node: Element,
    rect: () => DOMRect | undefined,
  ): NoteAnchorElement => ({
    contextElement: node,
    getBoundingClientRect: () => rect() ?? new DOMRect(),
  });
  // One set of live ends per annotation while its end node is unchanged, so
  // card positioning keeps its anchor and scroll subscriptions between
  // renders; the ranges are looked up on every read, since repaints rebuild
  // them.
  const ends = new Map<
    string,
    {
      node: Element;
      element: NoteAnchorElement;
      start: NoteAnchorElement;
      topRight?: NoteAnchorElement;
    }
  >();
  // A note stays on the side it was made on: source notes in source text
  // (the PDF page, reflowed source), translation notes in
  // translated text. Linked marks and figure badges on the other side of a
  // parallel view never host its card. Only translated sentences are targets.
  const onSide = (annotation: Annotation, range: Range) =>
    !!elementOf(range.endContainer)?.closest("[data-translation-block]") ===
    !!annotation.location.translation;
  const removeNoteAnchors = anchors.add((id, bounds) => {
    for (const { range } of noted.get(id) ?? []) {
      const pane = elementOf(range.endContainer)?.closest<HTMLElement>(
        ".pdf-container, .translation-document",
      );
      if (!pane) continue;
      const container = anchors.layer(pane);
      if (!container) continue;
      // The noted ranges in this pane, read live: repaints rebuild them.
      const ranges = () =>
        (noted.get(id) ?? []).flatMap((mark) =>
          pane.contains(mark.range.endContainer) ? [mark.range] : [],
        );
      const last = ranges().at(-1)!;
      const node = elementOf(last.endContainer)!;
      const marker = markerRects.get(last);
      const view = marker && pane.getBoundingClientRect();
      const rect =
        marker && view
          ? new DOMRect(
              marker.x + view.left - pane.scrollLeft,
              marker.y + view.top - pane.scrollTop,
              marker.width,
              marker.height,
            )
          : lastRect(last);
      const visible = visibleIn(pane, rect, bounds, view);
      if (!visible) continue;
      const page = !!node.closest(".textLayer");
      let end = ends.get(id);
      if (end?.node !== node) {
        end = {
          node,
          element: live(node, () => lastRect(ranges().at(-1))),
          start: live(node, () => firstRect(ranges()[0])),
          topRight: page
            ? undefined
            : live(node, () => {
                const first = ranges()[0];
                const line = firstRect(first);
                if (!line) return;
                const paragraph =
                  elementOf(first.startContainer)?.closest(
                    "[data-reflow-block], [data-translation-block]",
                  ) ?? pane;
                return new DOMRect(
                  paragraph.getBoundingClientRect().right,
                  line.top,
                  0,
                  0,
                );
              }),
        };
        ends.set(id, end);
      }
      // PDF text layers inherit PDF.js --scale-factor (zoom × 96/72);
      // reflowed text does not zoom.
      const factor = page
        ? parseFloat(getComputedStyle(node).getPropertyValue("--scale-factor"))
        : 0;
      return {
        rect: visible,
        scale: factor > 0 ? factor / (96 / 72) : 1,
        container,
        element: end.element,
        start: end.start,
        topRight: end.topRight,
      };
    }
    // A note on an image block (figure, table, formula) has no text range;
    // its card sits above the block, right-aligned, like reflowed text.
    // Figure notes belong to the source: the PDF page places its own, and
    // badges count only in reflowed PDF source, never in
    // a parallel translation pane.
    const badge = badges.get(id);
    if (badge) {
      // Source panes, or the only pane shown (reflow, translation-only); a
      // parallel translation pane's badge mirrors the source's.
      const pane = badge.closest<HTMLElement>(
        '.translation-panes[data-mode="translation"] .translation-document',
      );
      const visible =
        pane && visibleIn(pane, badge.getBoundingClientRect(), bounds);
      if (!pane || !visible) return;
      const container = anchors.layer(pane);
      if (!container) return;
      let end = ends.get(id);
      if (end?.node !== badge) {
        const block = () => badge.closest("section") ?? badge;
        const element = live(badge, () => badge.getBoundingClientRect());
        end = {
          node: badge,
          element,
          start: element,
          topRight: live(badge, () => {
            const rect = block().getBoundingClientRect();
            return new DOMRect(rect.right, rect.top, 0, 0);
          }),
        };
        ends.set(id, end);
      }
      return {
        rect: visible,
        scale: 1,
        container,
        element: end.element,
        start: end.start,
        topRight: end.topRight,
      };
    }
  });

  function layout() {
    markerRects = new WeakMap();
    // Read the ranges before attaching any bubbles. Alternating Range
    // reads and live DOM writes forces a separate layout for each note.
    if (pane) {
      let layer = pane.querySelector<HTMLElement>(
        ":scope > .neoread-note-layer",
      );
      const markers = document.createDocumentFragment();
      if (noted.size) {
        const view = pane.getBoundingClientRect();
        const left = pane.scrollLeft - view.left,
          top = pane.scrollTop - view.top;
        for (const group of noted.values()) {
          const { annotation, range } = group.at(-1)!;
          if (!pane.contains(range.endContainer)) continue;
          const rect = lastRect(range);
          if (!rect) continue;
          // Keep exact content coordinates with the marker. Asking for
          // an offscreen Range again would force Chromium to lay it out.
          markerRects.set(
            range,
            new DOMRect(
              rect.left + left,
              rect.top + top,
              rect.width,
              rect.height,
            ),
          );
          const marker = createNoteMarker();
          marker.style.setProperty("--annotation-color", annotation.color);
          marker.style.left = rect.right + left + "px";
          marker.style.top = rect.top + top + "px";
          markers.append(marker);
        }
      }
      if (!markers.childElementCount) layer?.remove();
      else {
        if (!layer) {
          layer = document.createElement("div");
          layer.className = "neoread-note-layer";
          pane.append(layer);
        }
        layer.replaceChildren(markers);
      }
    }

    anchors.changed();
  }
  return {
    update(marks: Mark[], annotations: Annotation[]) {
      const notedIds = new Set(
        annotations.filter((a) => a.note.trim()).map((a) => a.id),
      );
      badges.clear();
      if (pane && notedIds.size) {
        for (const badge of pane.querySelectorAll<HTMLElement>(
          `[${figureNoteAttribute}]`,
        )) {
          for (const id of badge
            .getAttribute(figureNoteAttribute)!
            .split(" ")) {
            if (notedIds.has(id)) badges.set(id, badge);
          }
        }
      }
      for (const [id, end] of ends)
        if (!notedIds.has(id) || !host.contains(end.node)) ends.delete(id);
      noted.clear();
      for (const mark of marks) {
        const { id, note } = mark.annotation;
        if (!note?.trim() || !onSide(mark.annotation, mark.range)) continue;
        const group = noted.get(id);
        if (group) group.push(mark);
        else noted.set(id, [mark]);
      }
    },
    layout,
    destroy() {
      removeNoteAnchors();
      pane?.querySelector(":scope > .neoread-note-layer")?.remove();
      unmount?.();
    },
  };
}
