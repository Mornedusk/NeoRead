import type { DocumentLocation } from "./location";

export interface Annotation {
  id: string;
  documentId: string;
  kind: "highlight" | "underline" | "note" | "question" | "bookmark";
  location: DocumentLocation;
  quote: string;
  /** The note text, or the question for a question. */
  note: string;
  color: string;
  createdAt: string;
  /** Chat message that answers a question. */
  answerId?: string;
  /** A question closed without an answer. */
  resolved?: boolean;
  /** The reader's labels for filtering annotations. */
  tags?: string[];
}
