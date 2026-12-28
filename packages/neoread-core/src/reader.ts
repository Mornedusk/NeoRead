import type { Annotation } from "./annotations";
import type { Document, TOCItem, SearchResult } from "./library";
import type {
  DocumentLocation,
  PDFLocation,
  ReadingAnchor,
  PDFReadingAnchor,
  PDFPassage,
  PDFSentenceLink,
} from "./location";
import type { PDFBlock, TranslationBlock } from "./processing";
import type { ReaderTheme } from "./settings";

export interface SelectionAnchor {
  x: number;
  top: number;
  bottom: number;
  /** Top of the selection's first painted line; editors open above it. */
  first?: number;
}
export interface ReaderSelection {
  /** Independent sides selected together, saved as separate highlights. */
  parts?: ReaderSelection[];
  /** Nearby source text, captured before the DOM selection is cleared. */
  context?: { before: string; after: string };
  /** Transient renderer viewport position; never persist as a document anchor. */
  anchor?: SelectionAnchor;
  text: string;
  location: DocumentLocation;
}
export interface ReaderAnnotationTarget {
  ids: string[];
  anchor: SelectionAnchor;
}
export type PDFBlockAction =
  | "attach"
  | "preview"
  | "copy"
  | "explain"
  | "translate"
  | "note"
  | "removeNote";
/** The target region of a hovered internal PDF link, rendered as an image. */
export interface LinkPreview {
  /** The link's rectangle in viewport coordinates. */
  anchor: { left: number; top: number; width: number; height: number };
  page: number;
  image: string;
  /** Image width divided by height. */
  ratio: number;
  /** Exact target for the preview's explicit navigation control. */
  location?: PDFLocation;
  /** Re-render the crop from the PDF at the requested physical pixel width. */
  renderImage?: (width: number, signal: AbortSignal) => Promise<string>;
}
export interface ReaderEvents {
  /** Show (or hide with null) a preview of an internal link's target. */
  linkPreview?: (preview: LinkPreview | null) => void;
  /** An internal link is about to move away from this location. */
  internalLink?: (origin: DocumentLocation) => void;
  blockHover?: (block: PDFBlock | null) => void;
  annotation?: (target: ReaderAnnotationTarget | null) => void;
  /** Hover preview only; never select or copy annotation text. */
  annotationHover?: (target: ReaderAnnotationTarget | null) => void;
  zoom?: (
    zoom: ReaderTheme["zoom"],
    origin?: "focus" | "layout",
    widthRatio?: number,
  ) => void;
  readingAnchor?: (anchor: PDFReadingAnchor) => void;
  blockFocus?: (block: PDFBlock) => void;
  blockAction?: (
    block: PDFBlock,
    action: PDFBlockAction,
    translation?: ReaderSelection,
  ) => void;
  location: (location: DocumentLocation, percentage: number) => void;
  selection: (selection: ReaderSelection | null) => void;
}
export interface ReaderAdapter {
  open(document: Document): Promise<void>;
  getTOC(): Promise<TOCItem[]>;
  getPageCount?(): number;
  getLocation(): DocumentLocation;
  goTo(location: DocumentLocation): Promise<void>;
  next(): Promise<void>;
  previous(): Promise<void>;
  search(query: string): Promise<SearchResult[]>;
  getSelection(): ReaderSelection | null;
  clearSelection(): void;
  highlight(annotations: Annotation[]): Promise<void>;
  setTheme(theme: ReaderTheme): Promise<void>;
  /** Layout choices that must apply before the first page is shown. */
  preferTheme?(theme: ReaderTheme): void;
  getContext(): Promise<string>;
  /** Whether most of a remembered viewport position is on screen again. */
  isNear?(location: DocumentLocation): boolean;
  setBlocks?(blocks: PDFBlock[]): void;
  setSearchBlocks?(blockIds: string[]): void;
  hoverBlock?(blockId: string | null): void;
  pageAspectRatio?(page: number): number | undefined;
  /** Re-renders a PDF block from vectors; `width` targets device pixels. */
  renderBlockImage?(
    blockId: string,
    signal: AbortSignal,
    width?: number,
    theme?: ReaderTheme,
  ): Promise<Blob>;
  followBlock?(anchor: ReadingAnchor): Promise<void>;
  previewCitation?(
    location: PDFLocation,
    anchor: HTMLAnchorElement,
  ): Promise<void>;
  hideCitationPreview?(): void;
  resolveCitation?(
    blockId: string,
    label: string,
  ): Promise<PDFLocation | undefined>;
  focusSentences?(
    blockId: string,
    sources: string[],
    scroll?: boolean,
  ): Promise<void>;
  sentenceRanges?(passages: PDFPassage[]): Range[];
  prepareAnnotation?(selection: ReaderSelection): Promise<ReaderSelection>;
  focusPassages?(passages: PDFPassage[], scroll?: boolean): Promise<void>;
  matchSentences?(
    location: PDFLocation,
    translations: TranslationBlock[],
  ): Promise<PDFSentenceLink[]>;
  focusBlock?(blockId: string, layout: "source" | "parallel"): Promise<void>;
  /** Center the paragraph containing a saved location, like clicking it. */
  focusLocation?(location: DocumentLocation): Promise<void>;
  /** Scroll a saved annotation into view at once, keeping the zoom. */
  jumpToAnnotation?(location: DocumentLocation): Promise<void>;
  /** Center the source block for a chat reference when one can be located. */
  focusReference?(location: DocumentLocation, text: string): Promise<boolean>;
  /** Briefly mark the source block after following a chat reference. */
  flashReference?(location: DocumentLocation, text: string): void;
  /** Save single-pane PDF zoom before a synchronized mode transition. */
  captureSourceZoom?(): void;
  /** Restore zoom and center after single-pane layout commits. Returns true when
   * the center was restored, false when only the zoom was, and undefined when
   * nothing was saved. "paragraph" leaves positioning to the caller. */
  restoreSourceZoom?(
    center?: "saved" | "current" | "paragraph",
  ): boolean | undefined;
  /** Drop a saved snapshot after newer input supersedes its restoration. */
  discardSourceZoom?(): void;
  cancelBlockFocus?(): void;
  /** Re-render the hovered paragraph's toolbar after its tools changed. */
  refreshBlockTools?(): void;
  destroy(): Promise<void>;
}

export interface ReadingFocusLease {
  sessionId: string;
  generation: number;
  seq: number;
}

export interface ReadingFocus extends ReadingFocusLease {
  documentId: string;
  page: number;
}
