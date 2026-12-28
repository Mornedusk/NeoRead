import { expect, it, vi } from "vitest";
import type { PDFDocumentProxy } from "../pdfjs";
import type { PDFBlock } from "@neoread/core";
import { numberedReference, resolvePDFCitation } from "./pdf-citations";
const block: PDFBlock = {
  id: "p1-b1",
  page: 1,
  label: "text",
  text: "See [6].",
  bounds: { x: 0, y: 0.3, width: 1, height: 0.3 },
};
it("resolves the original citation annotation to its exact PDF page and position", async () => {
  const view = {
    width: 600,
    height: 800,
    viewBox: [0, 0, 600, 800],
    convertToViewportPoint: (x: number, y: number) => [x, 800 - y],
  };
  const page = {
    getViewport: () => view,
    getAnnotations: async () => [
      { subtype: "Link", dest: "cite.six", rect: [100, 500, 120, 512] },
    ],
    getTextContent: async () => ({
      items: [
        {
          str: "[6]",
          width: 20,
          height: 12,
          transform: [12, 0, 0, 12, 100, 500],
        },
      ],
    }),
  };
  const pdf = {
    getPage: vi.fn(async () => page),
    getDestination: vi.fn(async () => [
      { num: 12, gen: 0 },
      { name: "XYZ" },
      72,
      700,
    ]),
    getPageIndex: vi.fn(async () => 8),
  };
  expect(
    await resolvePDFCitation(pdf as unknown as PDFDocumentProxy, block, "6"),
  ).toEqual({ type: "pdf", page: 9, x: 0.12, y: 0.125 });
  expect(
    await resolvePDFCitation(pdf as unknown as PDFDocumentProxy, block, "7"),
  ).toBeUndefined();
});
it("only falls back to numbered bibliography blocks, preserving references within a multi-entry block", () => {
  const refs = {
    ...block,
    id: "p9-b1",
    page: 9,
    label: "reference_content",
    text: "[5] Five\n[6] Six",
  };
  expect(numberedReference([block, refs], "6")).toEqual({
    type: "pdf",
    page: 9,
    x: 0,
    y: 0.44999999999999996,
  });
  expect(numberedReference([block, refs], "8")).toBeUndefined();
});

it.each([
  ["14", "15"],
  ["^{14}", "^{15}"],
  ["(14)", "(15)"],
  ["14.", "15."],
  ["[14]", "[15]"],
])(
  "locates %s and %s using the same ordinal boundaries as reflow",
  (first, second) => {
    const refs = {
      ...block,
      label: "reference",
      text: "plain extraction",
      mathText:
        first +
        " First.\n" +
        second +
        " R. D. Milroy, Phys. Plasmas 6 , 2771 (1999).",
    };
    expect(numberedReference([refs], "15")?.y).toBeCloseTo(0.45);
    expect(numberedReference([refs], "6")).toBeUndefined();
    const merged = {
      ...refs,
      text: refs.mathText.replace("\n", " "),
      mathText: undefined,
    };
    expect(numberedReference([merged], "15")?.y).toBeGreaterThan(
      block.bounds.y,
    );
  },
);

it("uses glyph widths for proportional-font lines and excludes the next line's baseline", async () => {
  const glyphs = [...("WWWW[6]" + "i".repeat(30))].map((unicode) => ({
    unicode,
    width:
      unicode === "W"
        ? 1000
        : unicode === "i"
          ? 100
          : unicode === "6"
            ? 500
            : 300,
  }));
  const page = {
    getViewport: () => ({
      width: 600,
      height: 800,
      viewBox: [0, 0, 600, 800],
      convertToViewportPoint: (x: number, y: number) => [x, 800 - y],
    }),
    getAnnotations: async () => [
      { subtype: "Link", dest: "six", rect: [56, 500, 61, 510] },
    ],
    getTextContent: async () => ({
      items: [
        {
          str: `WWWW [6] ${"i".repeat(30)}`,
          fontName: "F1",
          width: 87,
          height: 12,
          transform: [10, 0, 0, 10, 10, 500],
        },
        {
          str: "6",
          fontName: "F1",
          width: 5,
          height: 12,
          transform: [10, 0, 0, 10, 56, 489],
        },
      ],
    }),
    getOperatorList: async () => ({
      fnArray: [1, 2],
      argsArray: [["F1", 10], [glyphs]],
    }),
  };
  const pdf = {
    getPage: async () => page,
    getDestination: async () => [8, { name: "XYZ" }, 72, 700],
  };
  const target = await resolvePDFCitation(
    pdf as unknown as PDFDocumentProxy,
    block,
    "6",
    { setFont: 1, showText: 2, save: 3, restore: 4 },
  );
  expect(target).toEqual({ type: "pdf", page: 9, x: 0.12, y: 0.125 });
});

it("does not infer a first chapter for ambiguous bibliography labels", () => {
  const ref = {
    id: "first",
    page: 2,
    label: "reference",
    text: "[7] First.",
    bounds: { x: 0, y: 0, width: 1, height: 1 },
  };
  expect(
    numberedReference([ref, { ...ref, id: "second", page: 99 }], "7"),
  ).toBeUndefined();
});
