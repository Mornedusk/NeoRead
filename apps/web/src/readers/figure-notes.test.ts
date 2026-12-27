import { expect, it } from "vitest";
import type { Annotation, PDFBlock } from "@neoread/core";
import {
  figureBlock,
  figureImages,
  figureNotes,
  figureSelection,
} from "./figure-notes";

const bounds = { x: 0.1, y: 0.2, width: 0.6, height: 0.4 };
const pdfBlock = (id: string, extra: Partial<PDFBlock> = {}): PDFBlock => ({
  id,
  page: 3,
  label: "chart",
  bounds,
  text: "",
  image: `${id}.png`,
  caption: "Figure 2. Results",
  ...extra,
});
const note = (location: Annotation["location"]): Annotation => ({
  id: "n1",
  documentId: "d",
  kind: "note",
  location,
  quote: "Figure 2. Results",
  note: "remember",
  color: "#facc15",
  createdAt: "",
});

it("saves a PDF figure note as an ordinary positioned note", () => {
  expect(figureSelection(pdfBlock("p3-b4"))).toEqual({
    text: "Figure 2. Results",
    location: { type: "pdf", page: 3, rects: [bounds] },
  });
  expect(figureSelection(pdfBlock("p3-b4", { caption: "" })).text).toBe("");
});

it("finds a PDF figure by its bounds after the layout renumbers blocks", () => {
  const annotation = note(figureSelection(pdfBlock("p3-b4")).location);
  // A reparse shifted the block number and its box by a few points.
  const moved = pdfBlock("p3-b6", {
    bounds: { x: 0.11, y: 0.21, width: 0.6, height: 0.39 },
  });
  expect(
    figureBlock(annotation, [pdfBlock("p3-b4", { image: undefined }), moved]),
  ).toBe(moved);
  expect(figureNotes([annotation], [moved])).toEqual(
    new Map([["p3-b6", ["n1"]]]),
  );
});

it("does not attach a note to a different or split figure", () => {
  const annotation = note(figureSelection(pdfBlock("p3-b4")).location);
  const half = pdfBlock("p3-b4", { bounds: { ...bounds, width: 0.25 } });
  expect(figureBlock(annotation, [half])).toBeUndefined();
  expect(
    figureBlock(annotation, [pdfBlock("p4-b1", { page: 4 })]),
  ).toBeUndefined();
  // A text note over the same area is not a figure note.
  expect(
    figureBlock(note({ type: "pdf", page: 3, rects: [bounds, bounds] }), [
      pdfBlock("p3-b4"),
    ]),
  ).toBeUndefined();
});
