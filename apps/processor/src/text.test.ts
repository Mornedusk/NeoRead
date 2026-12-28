import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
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
