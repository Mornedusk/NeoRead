import type { components } from "../../api-client/src/schema";

type Schemas = components["schemas"];
export type PDFLocation = Schemas["DocumentLocation"];
export type TranslationRange = Schemas["TranslationRange"];
export type TranslationLocation = Schemas["TranslationLocation"];
export type DocumentLocation = PDFLocation;
export interface ReadingAnchor {
  blockId: string;
  fraction: number;
}
/** Kept for PDF consumers; the anchor itself has no page coordinates. */
export type PDFReadingAnchor = ReadingAnchor;
export function locationLabel(location?: DocumentLocation): string {
  if (!location) return "尚未开始";
  return `第 ${location.page} 页`;
}
