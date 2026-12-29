// @vitest-environment jsdom
import { expect, it } from "vitest";
import type {
  Annotation,
  TranslationBlock,
  TranslationRange,
} from "@neoread/core";
import { translatedAnnotationRanges } from "./annotations";
const row: TranslationBlock = {
  status: "failed",
  target: "**词**😀词",
  blockId: "a",
  sourceHash: "h",
};
const host = document.createElement("section");
host.innerHTML =
  '<div data-translation-block="a"><strong>词</strong>😀词</div>';
const resolve = (part: Partial<TranslationRange>) =>
  translatedAnnotationRanges(
    new Map([["a", host]]),
    {
      location: {
        translation: {
          ranges: [
            {
              blockId: "a",
              sourceHash: "h",
              quote: "词",
              targetText: row.target,
              ...part,
            },
          ],
        },
      },
    } as Annotation,
    new Map([["a", row]]),
  ).map((m) => m.range);
it("retains the second occurrence using rendered evidence", () => {
  const [range] = resolve({ start: 3, end: 4, renderedText: "词😀词" });
  expect(range.toString()).toBe("词");
  expect(range.startContainer).toBe(host.firstChild!.lastChild);
  expect(resolve({ start: 0, end: 1 })).toEqual([]);
  expect(resolve({ quote: "词😀" }).map(String)).toEqual(["词😀"]);
});
it("never paints unresolved or stale ranges even if a unique match exists", () => {
  expect(resolve({ unresolved: true, quote: "😀" })).toEqual([]);
  expect(resolve({ sourceHash: "stale", quote: "😀" })).toEqual([]);
  expect(resolve({ wholeBlock: true, targetText: "old" })).toEqual([]);
  expect(resolve({ wholeBlock: true, quote: row.target }).map(String)).toEqual([
    "词😀词",
  ]);
});
