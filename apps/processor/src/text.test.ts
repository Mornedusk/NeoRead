import { getDocument, OPS } from "pdfjs-dist/legacy/build/pdf.mjs";
import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import { expect, it } from "vitest";
import { extractTextSpans } from "./text";
import { readingRegions } from "./layout";
import { repairTextBlocks } from "./repair";

function documentWithForm(stream: string, form = "", grouped = false) {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 400] /Resources << /Font << /F1 4 0 R /F2 7 0 R >> /XObject << /Form 6 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    `<< /Type /XObject /Subtype /Form ${grouped ? "/Group << /S /Transparency >>" : ""} /BBox [0 0 100 40] /Matrix [1 0 0 1 10 0] /Resources << /Font << /F2 7 0 R >> >> /Length ${form.length} >>\nstream\n${form}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((object, i) => {
    const offset = pdf.length;
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return `${String(offset).padStart(10, "0")} 00000 n \n`;
  });
  const xref = pdf.length;
  const size = objects.length + 1;
  pdf += `xref\n0 ${size}\n0000000000 65535 f \n${offsets.join("")}trailer\n<< /Root 1 0 R /Size ${size} >>\nstartxref\n${xref}\n%%EOF\n`;
  return getDocument({
    data: new TextEncoder().encode(pdf),
    useSystemFonts: true,
  });
}

// PDF.js text origins in a 1000-unit page with a downward viewport.
function metricPage(items: [string, string, number, number][], clip = false) {
  return {
    getViewport: ({ scale }: { scale: number }) => ({
      width: 1000 * scale,
      height: 1000 * scale,
      transform: [scale, 0, 0, scale, 0, 0],
    }),
    getOperatorList: async () =>
      clip
        ? {
            fnArray: [
              OPS.paintFormXObjectBegin,
              OPS.setFont,
              OPS.showText,
              OPS.paintFormXObjectEnd,
            ],
            argsArray: [[null, [0, 100, 1000, 200]], ["CMEX9", 12.6], [], []],
          }
        : { fnArray: [], argsArray: [] },
    commonObjs: { has: () => false },
    getTextContent: async () => ({
      styles: {
        bar: { ascent: 0.056, descent: 0 },
        CMEX9: { ascent: 0.042, descent: -0.6 },
        body: { ascent: 0.7, descent: -0.2 },
      },
      items: items.map(([fontName, str, x, y]) => ({
        fontName,
        str,
        transform: [12.6, 0, 0, 12.6, x, y],
        width: 6,
      })),
    }),
    cleanup() {},
  } as unknown as PDFPageProxy;
}

it("keeps the bottom corners of Eq. (2) with the formula on extraction and repair", async () => {
  const page = metricPage([
    ["bar", "\uf8f0", 719.7, 463.5],
    ["bar", "\uf8fb", 798.8, 463.5],
    ["body", "He\x00re,\x85 n e (0)", 520, 477],
  ]);
  const regions = [
    {
      id: "p6-b9",
      page: 6,
      order: 0,
      confidence: 1,
      label: "display_formula",
      bounds: { x: 0.6262, y: 0.4233, width: 0.3022, height: 0.0405 },
    },
    {
      id: "p6-b10",
      page: 6,
      order: 1,
      confidence: 1,
      label: "text",
      bounds: { x: 0.5104, y: 0.4669, width: 0.4209, height: 0.152 },
    },
  ];
  const expected = ["\uf8f0 \uf8fb", "Here, n e (0)"];
  for (const scale of [1, 2]) {
    const spans = await extractTextSpans(page, scale);
    expect(spans[0].baseline).toBeCloseTo(0.4635, 8);
    expect(spans[0].bounds.y).toBeCloseTo(0.4635 - 0.8 * 0.0126, 8);
    expect(spans[0].bounds.height).toBeCloseTo(0.0126, 8);
    expect(readingRegions(regions, spans).blocks.map((b) => b.text)).toEqual(
      expected,
    );
  }
  const pdf = { getPage: async () => page } as unknown as PDFDocumentProxy;
  const repaired = await repairTextBlocks(
    pdf,
    regions.map((r) => ({ ...r, text: "old", mathText: "old" })),
  );
  expect(repaired.blocks.map((b) => b.text)).toEqual(expected);
  expect(repaired.blocks.every((b) => !b.mathText)).toBe(true);
  expect(repaired.unmatched.size).toBe(0);
});

it("clips and deduplicates using the hanging glyph's actual extent", async () => {
  const page = metricPage(
    [
      ["CMEX9", "∑", 20, 90], // A full em would reach the clip at 100.
      ["CMEX9", "∑", 20, 95],
      ["CMEX9", "∑", 20.1, 95.1],
    ],
    true,
  );
  for (const scale of [1, 2]) {
    const spans = await extractTextSpans(page, scale);
    expect(spans).toHaveLength(1);
    const { bounds, em } = spans[0];
    expect(em).toBeCloseTo(0.0126, 8);
    expect(bounds.y).toBeCloseTo(0.095 - 0.0126 * 0.042, 8);
    expect(bounds.y + bounds.height).toBeCloseTo(0.095 + 0.0126 * 0.6, 8);
  }
});

it("retains a 0.24 em lift lost in a PDF.js prose run, including on text repair", async () => {
  const task = documentWithForm(
    "BT /F1 10 Tf 40 350 Td (of) Tj 12 2.4 Td (~) Tj /F2 10 Tf -0.7 -2.4 Td (b) Tj /F1 7 Tf 5 -1.5 Td (i) Tj ET",
  );
  try {
    const pdf = await task.promise;
    const page = await pdf.getPage(1);
    const layer = (await page.getTextContent()).items.flatMap((i) =>
      "str" in i ? [i.str] : [],
    );
    expect(layer[0]).toBe("of ~");
    const region = {
      label: "text",
      order: 0,
      confidence: 1,
      bounds: { x: 0, y: 0, width: 1, height: 1 },
    };
    for (const scale of [1, 2]) {
      const spans = await extractTextSpans(page, scale);
      expect(spans.map((s) => s.text)).toEqual(["of", "~", "b", "i"]);
      expect(spans[2].baseline! - spans[1].baseline!).toBeCloseTo(2.4 / 400, 6);
      const block = readingRegions([region], spans).blocks[0];
      expect(block.text.replace(/\s/g, "")).toBe(
        layer.join("").replace(/\s/g, ""),
      );
      expect(block.mathText).toBe("of b\u0303_{i}");
    }
    const repaired = await repairTextBlocks(pdf, [
      { ...region, id: "p1-b1", page: 1, text: "old" },
    ]);
    expect(repaired.blocks[0]).toMatchObject({
      text: "of ~ b i",
      mathText: "of b\u0303_{i}",
    });
  } finally {
    await task.destroy();
  }
});

it("drops slightly offset overprint without dropping the same word elsewhere", async () => {
  const task = documentWithForm(
    [
      "BT /F1 12 Tf",
      "1 0 0 1 40 350 Tm (Foreword) Tj",
      "1 0 0 1 40.4 350.1 Tm (Foreword) Tj",
      "1 0 0 1 210 350 Tm (Foreword) Tj",
      "1 0 0 1 40 330 Tm (Foreword) Tj ET",
    ].join("\n"),
  );
  try {
    const page = await (await task.promise).getPage(1);
    for (const scale of [1, 2]) {
      const spans = await extractTextSpans(page, scale);
      expect(spans.map(({ text }) => text.trim())).toEqual([
        "Foreword",
        "Foreword",
        "Foreword",
      ]);
      expect(spans.map(({ bounds }) => bounds.x)).toEqual([0.1, 0.525, 0.1]);
      expect(spans[2].bounds.y).toBeGreaterThan(spans[0].bounds.y);
    }
  } finally {
    await task.destroy();
  }
});

it("keeps both placements of a reused form and restores page coordinates", async () => {
  const task = documentWithForm(
    "q 2 0 0 2 20 200 cm /Form Do Q q 1 0 0 1 30 60 cm /Form Do Q",
    "BT /F2 12 Tf 0 20 Td (Label) Tj 120 0 Td (Hidden) Tj ET",
  );
  try {
    const page = await (await task.promise).getPage(1);
    const spans = await extractTextSpans(page);
    expect(spans.map((s) => s.text.trim())).toEqual(["Label", "Label"]);
    expect(spans.map((s) => s.bounds.x)).toEqual([0.1, 0.1]);
    expect(spans[0].bounds.y).toBeLessThan(spans[1].bounds.y);
  } finally {
    await task.destroy();
  }
});

it("keeps unrestricted page text when its font also occurs in a form", async () => {
  const task = documentWithForm(
    "q 1 0 0 1 30 200 cm /Form Do Q BT /F2 12 Tf 40 350 Td (Heading) Tj ET",
    "BT /F2 12 Tf 0 20 Td (Label) Tj ET",
  );
  try {
    const page = await (await task.promise).getPage(1);
    const spans = await extractTextSpans(page);
    expect(spans.map((s) => s.text.trim())).toEqual(["Label", "Heading"]);
  } finally {
    await task.destroy();
  }
});

it.each([false, true])(
  "keeps only visible text in a cropped form (transparency group %s)",
  async (grouped) => {
    const task = documentWithForm(
      "BT /F1 12 Tf 40 350 Td (Heading) Tj ET q 1 0 0 1 30 200 cm /Form Do Q",
      "BT /F2 12 Tf 0 145 Td (Heading) Tj 0 -125 Td (Label) Tj 120 0 Td (Hidden) Tj ET",
      grouped,
    );
    try {
      const page = await (await task.promise).getPage(1);
      for (const scale of [1, 2]) {
        const spans = await extractTextSpans(page, scale);
        expect(spans.map(({ text }) => text.trim())).toEqual([
          "Heading",
          "Label",
        ]);
        expect(spans[1].bounds.x).toBeCloseTo(0.1);
        expect(spans[1].bounds.y).toBeCloseTo(0.43, 1);
      }
    } finally {
      await task.destroy();
    }
  },
);
