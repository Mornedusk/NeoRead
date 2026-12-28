import { createContext, type RefObject } from "react";
/**
 * Where readers show the end of each noted annotation, so always-shown cards
 * sit beside it, embedded in its scroll pane. On the original PDF page a card
 * keeps a remembered offset; reflowed and translated text has no stable
 * geometry, so its cards open at a default place and remember only their
 * size. A source returns an anchor only while that end is near the visible
 * part of its scroll pane.
 */
/** A live annotation end that positioning reads on every update. */
export interface NoteAnchorElement {
  getBoundingClientRect(): DOMRect;
  /** Scroll and resize of this element's ancestors reposition the card. */
  contextElement: Element;
}
export interface NoteAnchor {
  rect: DOMRect;
  /** CSS px per card unit: the PDF zoom, so cards scale with the page; 1 elsewhere. */
  scale: number;
  /** The annotation end, read live, that positions the card. */
  element: NoteAnchorElement;
  /** The annotation's first line; a new card opens above it. */
  start?: NoteAnchorElement;
  /**
   * Reflowed text only: the right edge of the annotation's paragraph on its
   * first line. Cards open above it, right-aligned, and keep no position.
   */
  topRight?: NoteAnchorElement;
  /**
   * The card layer inside the scroll pane: cards there are page content and
   * scroll with it on the compositor, clipped by the pane.
   */
  container: HTMLElement;
}
/** The interval of scroll offsets for which the mounted set stays unchanged. */
export class NoteWindow {
  private panes = new Map<Element, { min: number; max: number }>();
  include(pane: Element, start: number, end: number) {
    let bounds = this.panes.get(pane);
    if (!bounds)
      this.panes.set(pane, (bounds = { min: -Infinity, max: Infinity }));
    const top = pane.scrollTop;
    if (top <= start) bounds.max = Math.min(bounds.max, start);
    else if (top >= end) bounds.min = Math.max(bounds.min, end);
    else {
      bounds.min = Math.max(bounds.min, start);
      bounds.max = Math.min(bounds.max, end);
    }
  }
  crossed(pane: Element) {
    const bounds = this.panes.get(pane);
    return (
      bounds && (pane.scrollTop <= bounds.min || pane.scrollTop >= bounds.max)
    );
  }
}
export type NoteAnchorSource = (
  id: string,
  visible?: NoteWindow,
) => NoteAnchor | undefined;

export const ReadingPane = createContext<{
  pane: RefObject<HTMLElement | null>;
  active: boolean;
} | null>(null);

// The imperative PDF adapter and the React rows share their nearest reading
// pane. The overlay lives outside that pane and receives its ref via context.
const readers = new WeakMap<Element, NoteAnchors>();
export function noteAnchors(host: Element) {
  const root =
    host.closest(".reading-pane") ?? host.closest(".pdf-reading") ?? host;
  let anchors = readers.get(root);
  if (!anchors) readers.set(root, (anchors = new NoteAnchors()));
  return anchors;
}

export class NoteAnchors {
  private sources = new Set<NoteAnchorSource>();
  private listeners = new Set<() => void>();
  private layers = new Map<HTMLElement, HTMLElement>();

  changed() {
    this.listeners.forEach((listener) => listener());
  }
  add(source: NoteAnchorSource) {
    this.sources.add(source);
    this.changed();
    return () => {
      this.sources.delete(source);
      this.changed();
    };
  }
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  find(id: string, visible?: NoteWindow) {
    for (const source of this.sources) {
      const anchor = source(id, visible);
      if (anchor) return anchor;
    }
  }
  mount(pane: HTMLElement) {
    const layer = document.createElement("div");
    layer.className = "neoread-card-layer";
    pane.append(layer);
    this.layers.set(pane, layer);
    return () => {
      this.layers.delete(pane);
      layer.remove();
    };
  }
  layer(pane: HTMLElement) {
    return this.layers.get(pane);
  }
  // Read every viewer before changing any layer. A card may extend beyond
  // the horizontal viewport but must stay clipped to the zoomed PDF.
  syncWidths() {
    const widths = [...this.layers].flatMap(([pane, layer]) => {
      const viewer = pane.querySelector(":scope > .pdfViewer");
      return viewer ? [{ layer, width: viewer.scrollWidth + "px" }] : [];
    });
    for (const { layer, width } of widths)
      if (layer.style.minWidth !== width) layer.style.minWidth = width;
  }
}

export const noteMarker = { size: 9, top: -5 };
export function createNoteMarker() {
  const marker = document.createElement("span");
  marker.className = "neoread-note-marker";
  marker.style.setProperty("--note-marker-size", noteMarker.size + "px");
  marker.style.setProperty("--note-marker-top", noteMarker.top + "px");
  marker.setAttribute("aria-hidden", "true");
  return marker;
}

/**
 * `rect` when it has size and lies within one pane height of the visible part
 * of `pane`, so cards stay mounted while they can still reach into view.
 * Sideways it never unmounts: a card may hang past the pane's edge while its
 * text is scrolled aside, and the card layer clips it. A collapsed pane (the
 * PDF page kept mounted, 0 px wide, behind reflowed text) shows no card, so
 * the visible text's source can place it.
 */
export function visibleIn(
  pane: Element,
  rect: DOMRect | undefined,
  visible?: NoteWindow,
  viewport?: DOMRect,
) {
  if (!rect || (!rect.width && !rect.height)) return;
  const view = viewport ?? pane.getBoundingClientRect();
  if (!view.width || !view.height) return;
  const offset = pane.scrollTop - view.top;
  visible?.include(
    pane,
    offset + rect.top - 2 * view.height,
    offset + rect.bottom + view.height,
  );
  return rect.bottom > view.top - view.height &&
    rect.top < view.bottom + view.height
    ? rect
    : undefined;
}
