import type { components, paths } from "../../api-client/src/schema";

type Schemas = components["schemas"];
export type ProcessingSample = Schemas["ProcessingSample"];
export type ProcessingStageTelemetry = Schemas["ProcessingStageTelemetry"];
export type ProcessingTelemetry = Schemas["ProcessingTelemetry"];
export type ProcessingStage = Schemas["ProcessingStage"];
export type Processing = Schemas["Processing"];
export type ProcessingPause = NonNullable<Processing["paused"]>;
type ProcessingControl =
  paths["/api/documents/{id}/processing/control"]["post"]["requestBody"]["content"]["application/json"];
export type ProcessingControlStage = ProcessingControl["stage"];
export type ProcessingControlAction = ProcessingControl["action"];
export type AssistanceAction =
  paths["/api/documents/{id}/assistance"]["post"]["requestBody"]["content"]["application/json"]["action"];

export interface PDFBlock {
  id: string;
  page: number;
  label: string;
  toc?: Schemas["PDFBlock"]["toc"];
  bounds: { x: number; y: number; width: number; height: number };
  text: string;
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
