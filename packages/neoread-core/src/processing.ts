export interface ProcessingStage {
  status: "queued" | "running" | "waiting" | "failed" | "complete";
  detail: string;
  warning?: string;
}
export interface Processing {
  retranslating?: boolean;
  /** Changes when a reparse publishes new source; readers reload source and translations. */
  layoutRevision?: string;
  autoTranslateMaxPages?: number;
  manualTranslation?: boolean;
  enabled?: boolean;
  /** Persisted execution scope. A chapter request supersedes paragraph work. */
  translationBlocks?: string[];
  translationScopeKind?: "paragraph" | "chapter";
  translating?: ProcessingStage;
  /** Image conversions: formulas and tables, independent of text. */
  converting?: ProcessingStage;
  conversionsDone?: number;
  conversionsTotal?: number;
  usageTracked?: boolean;
  startedAt?: string;
  completedAt?: string;
  incomplete?: boolean;
  documentId: string;
  phase: "learning" | "translating" | "ready";
  status: "queued" | "running" | "waiting" | "failed" | "complete" | "paused";
  pagesDone: number;
  pagesTotal: number;
  translationsDone: number;
  translationsTotal: number;
  detail: string;
  /** Provider rejection behind a waiting status; absent for an unusable agent. */
  waitReason?: "authentication" | "permission" | "billing";
  warning?: string;
  updatedAt: string;
  /** Background layout parsing of a book PDF; stays `complete` when done. */
  bookLayout?: {
    status: "queued" | "running" | "failed" | "complete";
    pagesDone: number;
    pagesTotal: number;
  };
}
export interface PDFBlock {
  id: string;
  page: number;
  label: string;
  bounds: { x: number; y: number; width: number; height: number };
  text: string;
  /** Extracted text with PDF layout superscripts and subscripts marked. */
  mathText?: string;
  /** This page has text recognized from its scanned image. */
  ocr?: boolean;
  /** Recognized lines in reading order; bounds are relative to the displayed page. */
  ocrLines?: { text: string; bounds: PDFBlock["bounds"] }[];
  image?: string;
  caption?: string;
}
export interface TranslationSentence {
  /** The model's sentence; it may repair PDF extraction errors. */
  source: string;
  target: string;
  /** Extracted text the sentence covers, when it differs from `source`. */
  anchor?: string;
}
/** Text used to find a sentence in the PDF text layer. */
export function sentenceAnchor(sentence: TranslationSentence): string {
  return sentence.anchor || sentence.source;
}
export interface TranslationBlock {
  blockId: string;
  sourceHash: string;
  /** idle: a book paragraph nobody has requested yet. */
  status: "idle" | "pending" | "running" | "complete" | "failed";
  sentences: TranslationSentence[];
  formulaMarkdown?: string;
  /** Table image converted to Markdown; only on PDF table blocks. */
  table?: TableConversion;
  error?: string;
}
/**
 * A captioned table's record status tracks its caption translation, so the
 * conversion keeps its own `status`/`error`; a captionless table uses the
 * record's. An empty status is a conversion nobody requested yet.
 */
export interface TableConversion {
  source: string;
  status?: "" | "idle" | "pending" | "running" | "complete" | "failed";
  error?: string;
  /** Set only once the conversion completed. */
  markdown?: string;
}
