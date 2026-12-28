import type { PDFDocumentProxy } from "pdfjs-dist";
import { expect, it, vi } from "vitest";
import { readingRegions } from "./layout";
import { repairTextBlocks } from "./repair";
import { extractTextSpans } from "./text";

vi.mock("./text", () => ({ extractTextSpans: vi.fn() }));

const pdf = {
  getPage: async () => ({
    getViewport: () => ({ width: 500, height: 700 }),
    cleanup() {},
  }),
} as unknown as PDFDocumentProxy;
const original = {
  id: "p1-b7",
  page: 1,
  label: "text",
  image: "assets/p1-b7.png",
  bounds: { x: 0, y: 0, width: 1, height: 1 },
  text: "Old x 2",
  mathText: "Old x^{2}",
};

it("removes stale mathText when replacing a formula with prose at fixed bounds", async () => {
  const text = "Some other prose";
  vi.mocked(extractTextSpans).mockResolvedValueOnce([
    { text, bounds: original.bounds },
  ]);
  const { blocks, unmatched } = await repairTextBlocks(pdf, [original]);
  const { mathText, ...fixed } = original;
  expect(blocks).toStrictEqual([{ ...fixed, text }]);
  expect(blocks[0]).not.toHaveProperty("mathText");
  expect(mathText).toBe("Old x^{2}");
  expect(unmatched.size).toBe(0);
});

it("regenerates the same scripts as a fresh layout without moving or splitting the block", async () => {
  const spans = [
    { text: "New x", bounds: { x: 0.1, y: 0.2, width: 0.2, height: 0.02 } },
    { text: "3", bounds: { x: 0.3, y: 0.196, width: 0.01, height: 0.012 } },
  ];
  vi.mocked(extractTextSpans).mockResolvedValueOnce(spans);
  const { blocks } = await repairTextBlocks(pdf, [original]);
  const fresh = readingRegions(
    [
      {
        label: original.label,
        bounds: original.bounds,
        order: 1,
        confidence: 1,
      },
    ],
    spans,
  );
  expect(blocks).toEqual([
    { ...original, text: "New x 3", mathText: "New x^{3}" },
  ]);
  expect(blocks[0].text).toBe(fresh.blocks[0].text);
  expect(blocks[0].mathText).toBe(fresh.blocks[0].mathText);
});

it("preserves the cached text and scripts on a page with no text layer", async () => {
  vi.mocked(extractTextSpans).mockResolvedValueOnce([]);
  expect((await repairTextBlocks(pdf, [original])).blocks).toEqual([original]);
});
