import { expect, it } from "vitest";
import type { TranslationBlock } from "@neoread/core";
import { captionPrefix, reflowBlockText, translatedText } from "./reflow";
const row: TranslationBlock = {
  blockId: "a",
  sourceHash: "h",
  status: "complete",
  target: "合并译文。",
  ocrText: "OCR",
  sourceMarkdown: "One $x$. Two.",
};
it("copies a repaired paragraph and a readable previous result after failure", () => {
  const block = { text: "PDF" };
  expect(reflowBlockText(block, { ...row, status: "failed" })).toBe(
    "One $x$. Two.\n\n合并译文。",
  );
  expect(
    reflowBlockText(block, { ...row, sourceMarkdown: undefined }, "source"),
  ).toBe("OCR");
  expect(reflowBlockText(block)).toBe("PDF");
  expect(translatedText({ ...row, status: "pending" })).toBe("");
  expect(translatedText({ ...row, target: "   " })).toBe("");
});
it.each(["FIG. 10.", "**FIG. 10.**"])(
  "preserves %s label spacing",
  (prefix) => {
    expect(captionPrefix(prefix + "  Text")).toMatchObject({
      label: "FIG. 10.",
      space: "  ",
      body: "Text",
    });
  },
);
it("keeps contents page numbers separate from numeric title suffixes", () => {
  expect(
    reflowBlockText(
      { text: "A...3", toc: { title: "A", page: "3" } },
      { ...row, target: "第 3" },
    ),
  ).toBe("A 3\n\n第 3 3");
});
