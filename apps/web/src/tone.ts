import type { Processing, ReadingStatus } from "@neoread/core";

export type Tone =
  | "library"
  | "reading"
  | "discovery"
  | "positive"
  | "attention"
  | "agent"
  | "archive"
  | "critical";

export const readingTone: Record<ReadingStatus, Tone> = {
  unread: "discovery",
  reading: "reading",
  done: "positive",
};

export function processingTone(status: Processing["status"]): Tone {
  if (status === "failed") return "critical";
  if (status === "complete") return "positive";
  return "agent";
}

export function tone(value: Tone | undefined) {
  return { "data-tone": value };
}
