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
export type TranslationBlock = Schemas["TranslationBlock"];
export type TableConversion = NonNullable<TranslationBlock["table"]>;
