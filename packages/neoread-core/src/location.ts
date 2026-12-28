/** Sentence pairs captured when marking; both sides share one annotation. */
export type SentenceLink = {
  origin: "source" | "translation";
  parts: {
    blockId: string;
    sourceHash: string;
    sentenceIndex: number;
    source: string;
    target: string;
  }[];
};
export type PDFLocation = {
  /** Independent source marks split from legacy translation-origin records. */
  sourceAnchors?: {
    blockId: string;
    source: string;
    page: number;
    bounds: { x: number; y: number; width: number; height: number };
    /** UTF-16 offsets in the rendered source paragraph at selection time. */
    start?: number;
    end?: number;
    text?: string;
  }[];
  type: "pdf";
  page: number;
  /** Paragraph visible in the PDF reflow view. */
  reflowBlockId?: string;
  /** Text projection of the same latest paragraph as the PDF coordinates. */
  reflowPosition?: { page: number; blockId: string };
  x?: number;
  y?: number;
  quote?: string;
  /** Search-only paragraph context and UTF-16 offset of the selected match. */
  quoteContext?: { text: string; start: number };
  sentenceLink?: SentenceLink;
  translation?: TranslationLocation;
  rects?: { x: number; y: number; width: number; height: number }[];
};
export type TranslationRecoveryAnchor = {
  /** Source sentence text survives changes to translation sentence boundaries. */
  sourceText?: string;
  /** Entire paragraph target; detects offsets shifted by preceding sentences. */
  targetText?: string;
  recovered?: boolean;
  wholeSentence?: boolean;
  matchedQuote?: string;
};
export type TranslationLocation = TranslationRecoveryAnchor & {
  blockId: string;
  sourceHash: string;
  sentenceIndexes: number[];
  start: number;
  end: number;
  ranges?: (TranslationRecoveryAnchor & {
    blockId: string;
    sourceHash: string;
    sentenceIndexes: number[];
    start: number;
    end: number;
    quote: string;
    /** Rendered paragraph text used to interpret the UTF-16 offsets. */
    renderedText?: string;
  })[];
};
export type DocumentLocation = PDFLocation;
export interface ReadingAnchor {
  blockId: string;
  fraction: number;
}
/** Kept for PDF consumers; the anchor itself has no page coordinates. */
export type PDFReadingAnchor = ReadingAnchor;
export interface PDFPassage {
  blockId: string;
  sources: string[];
  /** Offset in source text after removing whitespace and soft hyphens. */
  sourceOffset?: number;
}
export interface PDFSentenceLink {
  blockId: string;
  sentenceIndexes: number[];
}
export function locationLabel(location?: DocumentLocation): string {
  if (!location) return "尚未开始";
  return `第 ${location.page} 页`;
}
