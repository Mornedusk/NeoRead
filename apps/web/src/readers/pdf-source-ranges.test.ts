// @vitest-environment jsdom
import { expect, it } from "vitest";
import { resolveSourceSpan, pdfSourceRanges } from "./pdf-source-ranges";
it("normalizes ligatures and whitespace only at valid glyph boundaries", () => {
  expect(resolveSourceSpan("一 ﬁ\u00adle", { source: "file" })).toEqual({
    start: 2,
    end: 6,
  });
  expect(resolveSourceSpan("ﬁ", { source: "f" })).toBeUndefined();
  expect(resolveSourceSpan("abc abc", { source: "abc" })).toBeUndefined();
  expect(
    resolveSourceSpan("abc abc", {
      text: "abc abc",
      start: 4,
      end: 7,
      source: "abc",
    }),
  ).toEqual({ start: 4, end: 7 });
  expect(resolveSourceSpan("𝑦", { source: "y" })).toBeUndefined();
});
it("splits ranges by PDF.js run and excludes adjacent columns", () => {
  const page = document.createElement("div");
  page.dataset.pageNumber = "1";
  page.getBoundingClientRect = () => new DOMRect(0, 0, 100, 100);
  page.innerHTML =
    "<div><span>same</span><br/><span>same</span><span> line</span></div>";
  page
    .querySelectorAll("span")
    .forEach(
      (s, i) =>
        (s.getBoundingClientRect = () =>
          new DOMRect(i === 1 ? 60 : 0, 0, 30, 10)),
    );
  const block = {
    id: "a",
    label: "text",
    text: "same line",
    page: 1,
    bounds: { x: 0, y: 0, width: 0.5, height: 1 },
  };
  expect(
    pdfSourceRanges(page.firstElementChild as HTMLElement, block, {
      source: block.text,
    }).map(String),
  ).toEqual(["same", " line"]);
});

import oze from "./fixtures/oze-source-runs.json";
it("resolves a real Oze selection across lines without absorbing a displaced variable or an adjacent paragraph", () => {
  const page = document.createElement("div");
  page.dataset.pageNumber = String(oze.block.page);
  page.getBoundingClientRect = () => new DOMRect(0, 0, 1, 1);
  const layer = document.createElement("div");
  page.append(layer);
  for (const { bounds: b, text } of oze.runs) {
    const span = document.createElement("span");
    span.textContent = text;
    span.getBoundingClientRect = () => new DOMRect(b.x, b.y, b.width, b.height);
    layer.append(span);
  }
  const resolve = (source: string) =>
    pdfSourceRanges(layer, oze.block, { source }).map(String);
  expect(resolve("record-local graphs. If no cycle")).toEqual([
    "record-local",
    "graphs. If no cycle",
  ]);
  expect(resolve("cannot be read by other transactions")).toEqual([]);
  expect(resolve("to the finalizing phase for committing.")).toEqual([
    "to the finalizing phase for committing.",
  ]);
});
