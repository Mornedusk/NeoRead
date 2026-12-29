// @vitest-environment jsdom
import { expect, it } from "vitest";
import type { Annotation, PDFLocation } from "@neoread/core";
import { pdfSourceMarkRanges } from "./pdf-source-marks";
const blocks = ["Alpha Alpha", "Next"].map((text, i) => ({
  id: String(i),
  text,
  label: "text",
  page: 1,
  bounds: { x: 0, y: i / 2, width: 1, height: 0.5 },
}));
const rows = new Map(
  blocks.map(({ id, text }) => {
    const row = document.createElement("section");
    row.innerHTML = '<p data-reflow-source="' + id + '">' + text + "</p>";
    return [id, row];
  }),
);
function resolve(location: Partial<PDFLocation>) {
  return pdfSourceMarkRanges(
    { location: { type: "pdf", page: 1, ...location } } as Annotation,
    blocks,
    rows,
    new Map(),
    new Map(),
  );
}
it("uses saved offsets and rejects stale or ambiguous source evidence", () => {
  const a = {
    blockId: "0",
    page: 1,
    bounds: blocks[0].bounds,
    source: "Alpha",
  };
  expect(
    resolve({
      sourceAnchors: [{ ...a, text: blocks[0].text, start: 6, end: 11 }],
    })[0].startOffset,
  ).toBe(6);
  expect(resolve({ sourceAnchors: [a] })).toEqual([]);
  expect(
    resolve({
      sourceAnchors: [{ ...a, source: "Alpha Alpha", sourceHash: "old" }],
    }),
  ).toEqual([]);
});
it("projects native selections only across fully covered source paragraphs", () => {
  const loc = { rects: blocks.map((b) => b.bounds), quote: "Alpha Next" };
  expect(resolve(loc).map(String)).toEqual(["Alpha", "Next"]);
  expect(resolve({ ...loc, unresolved: true })).toEqual([]);
  expect(resolve({ ...loc, rects: loc.rects.slice(0, 1) })).toEqual([]);
});
