import { DOMMatrix, ImageData, Path2D } from "@napi-rs/canvas";
import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { join } from "node:path";
import { PDFiumDocument } from "./pdfium";
import { renderPage } from "./render-page";

Object.assign(globalThis, { DOMMatrix, ImageData, Path2D });
const { values } = parseArgs({
  options: {
    input: { type: "string" },
    output: { type: "string" },
    pages: { type: "string" },
  },
});
if (!values.input || !values.output || !values.pages)
  throw new Error("Usage: --input PDF --output DIRECTORY --pages 1,3");
const selected = [...new Set(values.pages.split(",").map(Number))];
if (!selected.length || selected.some((p) => !Number.isInteger(p) || p < 1))
  throw new Error("Invalid pages");
// PDF.js picks up the canvas globals while it loads, so it loads after them.
const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
const data = await readFile(values.input);
if (data.byteLength > 512 * 1024 * 1024) throw new Error("PDF exceeds 512 MB");
// PDF.js only measures the pages here, as it does for layout analysis.
const task = getDocument({ data: new Uint8Array(data) });
let pdfium: PDFiumDocument | undefined;
try {
  const pdf = await task.promise;
  if (selected.some((p) => p > pdf.numPages))
    throw new Error("Page outside PDF");
  pdfium = new PDFiumDocument(data);
  for (const number of selected) {
    const page = await pdf.getPage(number);
    const rendered = renderPage(page, pdfium);
    let image: Buffer;
    try {
      image = rendered.canvas.toBuffer("image/png");
    } finally {
      rendered.dispose();
      page.cleanup();
    }
    await writeFile(join(values.output, `page-${number}.png`), image, {
      flag: "wx",
      mode: 0o600,
    });
  }
} finally {
  pdfium?.close();
  await task.destroy();
}
