// @vitest-environment jsdom
import { it, expect } from "vitest";
import { readingSelection } from "./selection";
import { defaultPolicy } from "./blocks/presentation";
import { logicalSelection } from "./logical-selection";
import { blockTextCoordinates } from "./formula-coordinates";
import type { TranslationBlock } from "@neoread/core";
const blocks = ["a", "b", "c"].map((id) => ({
  id,
  page: 1,
  text: "Source",
  label: "text",
  bounds: { x: 0, y: 0, width: 1, height: 1 },
}));
const rows = new Map<string, TranslationBlock>(
  blocks.map(({ id }) => [
    id,
    { blockId: id, sourceHash: "h", target: "甲😀甲", status: "complete" },
  ]),
);
function select(html: string, start: number, end: number) {
  const host = document.createElement("div");
  host.innerHTML = html;
  const range = document.createRange();
  range.setStart(host.firstChild!.firstChild!, start);
  range.setEnd(host.lastChild!.lastChild!, end);
  Object.assign(range, { getBoundingClientRect: () => new DOMRect() });
  return readingSelection(
    host,
    range,
    logicalSelection(host, range, blocks, rows, defaultPolicy),
    rows,
  )!;
}
it("records only ranges, including unmounted whole paragraphs without invented endpoints", () => {
  const value = select(
    '<p data-translation-block="a">甲😀甲</p><p data-translation-block="c">甲😀甲</p>',
    3,
    3,
  );
  expect(value.location.translation).toEqual({
    ranges: [
      {
        blockId: "a",
        sourceHash: "h",
        quote: "甲",
        start: 3,
        end: 4,
        targetText: "甲😀甲",
      },
      {
        blockId: "b",
        sourceHash: "h",
        quote: "甲😀甲",
        targetText: "甲😀甲",
        wholeBlock: true,
      },
      {
        blockId: "c",
        sourceHash: "h",
        quote: "甲😀",
        start: 0,
        end: 3,
        targetText: "甲😀甲",
      },
    ],
  });
});
it("separates the sides and captures rendered UTF-16 context", () => {
  const value = select(
    '<p data-reflow-source="a">😀甲甲</p><p data-translation-block="a">甲甲</p>',
    3,
    1,
  );
  expect(value.parts?.[0].location.sourceAnchors).toMatchObject([
    { text: "😀甲甲", source: "甲", start: 3, end: 4 },
  ]);
  expect(value.parts?.[1].location.translation?.ranges).toMatchObject([
    { renderedText: "甲甲", quote: "甲", start: 0, end: 1 },
  ]);
});
it("excludes controls, refuses broken UTF-16 and treats math as indivisible", () => {
  const root = document.createElement("p");
  root.innerHTML =
    '甲😀<button>copy</button><span data-tex="a+b"><i>visual</i></span><span role="status">busy</span>乙';
  const p = blockTextCoordinates(root);
  expect(p.text).toBe("甲😀$a+b$乙");
  expect(p.restore(2, 3)).toEqual([]);
  expect(p.restore(3, 7)).toEqual([]);
  expect(p.restore(0, p.text.length).map(String)).toEqual([
    "甲😀",
    "visual",
    "乙",
  ]);
  const r = document.createRange();
  r.selectNodeContents(root.querySelector("i")!);
  expect(p.project(r)).toEqual({ start: 3, end: 8, quote: "$a+b$" });
});
