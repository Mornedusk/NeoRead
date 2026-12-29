// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import type { Annotation } from "@neoread/core";
import { annotationsAtPoint } from "./annotation-hover";
afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});
it("opens a partial PDF reflow mark only over the marked text", () => {
  const host = document.createElement("div");
  host.innerHTML =
    '<p data-reflow-block="b">First sentence. Second sentence.</p>';
  document.body.append(host);
  const paragraph = host.firstElementChild!;
  const text = paragraph.firstChild!;
  Object.defineProperty(Range.prototype, "getClientRects", {
    configurable: true,
    value: function (this: Range) {
      return [
        new DOMRect(
          this.startOffset * 10,
          0,
          (this.endOffset - this.startOffset) * 10,
          20,
        ),
      ];
    },
  });
  const range = document.createRange();
  range.setStart(text, 1);
  range.setEnd(text, 5);
  const annotation = {
    id: "a",
    kind: "note",
    note: "note",
    location: { type: "pdf", page: 1 },
  } as Annotation;
  const marks = [{ annotation, range }];
  const at = (x: number) =>
    annotationsAtPoint(host, [annotation], marks, x, 10).annotations;
  expect(at(30)).toEqual([annotation]); // inside "irst" (offsets 1..5)
  expect(at(100)).toEqual([]); // same sentence, outside the mark
  expect(at(220)).toEqual([]); // next sentence
  expect(annotationsAtPoint(host, [annotation], marks, 30, 10).rects).toEqual([
    new DOMRect(10, 0, 40, 20),
  ]);
});
it("returns every marked box so a card can open above the first line", () => {
  const host = document.createElement("div");
  host.innerHTML = '<p data-reflow-block="b">One two three four five six</p>';
  document.body.append(host);
  const text = host.firstElementChild!.firstChild!;
  const range = document.createRange();
  range.selectNodeContents(text);
  // A mark whose first line is partial and that continues on a second line.
  vi.spyOn(range, "getClientRects").mockReturnValue([
    new DOMRect(120, 100, 80, 20),
    new DOMRect(20, 124, 300, 20),
  ] as unknown as DOMRectList);
  const annotation = {
    id: "a",
    kind: "highlight",
    location: { type: "pdf", page: 1 },
    quote: "six",
    note: "",
    color: "#e6b94c",
  } as Annotation;
  // Pointing at the second line still reports the first line's box.
  const hit = annotationsAtPoint(
    host,
    [annotation],
    [{ annotation, range }],
    150,
    130,
  );
  expect(hit.annotations).toHaveLength(1);
  expect(hit.rects.map((rect) => [rect.top, rect.left])).toEqual([
    [100, 120],
    [124, 20],
  ]);
});
