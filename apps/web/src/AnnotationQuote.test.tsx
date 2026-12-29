import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { AnnotationQuote, reflowPDFQuote } from "./AnnotationQuote";
import type { PDFLocation } from "@neoread/core";
it.each([
  [
    "通过对 DAMAS 定位算法的研究，对\nDAMAS 算法进行改进。粗定\n位，提高定位的准确\n性。",
    "通过对 DAMAS 定位算法的研究，对DAMAS 算法进行改进。粗定位，提高定位的准确性。",
  ],
  [
    "Acoustic source\nlocalization improves accuracy.",
    "Acoustic source localization improves accuracy.",
  ],
  ["First line.\n\nSecond paragraph.", "First line.\n\nSecond paragraph."],
  ["中文\r\n换行", "中文换行"],
  ["  source  \n  text", "  source text"],
  ["locali\u00adzation", "locali\u00adzation"],
  ["locali\u00ad\nzation", "localization"],
  ["state-\nof-the-art", "state-of-the-art"],
])("reflows PDF layout lines: %j", (input, expected) => {
  expect(reflowPDFQuote(input)).toBe(expected);
});
it("reflows existing PDF quotes without changing stored anchors", () => {
  const quote = "粗定\n位，提高准确\n性。";
  const location: PDFLocation = { type: "pdf", page: 4, quote };
  expect(renderToStaticMarkup(<AnnotationQuote quote={quote} />)).toBe(
    "粗定位，提高准确性。",
  );
  expect(location.quote).toBe(quote);
});

it.each([
  ["https://host/\npath", "https://host/path"],
  ["See http://example.com/  \r\n  paper", "See http://example.com/paper"],
  ["https://host/a/\nb/\nc", "https://host/a/b/c"],
  ["www.example.com/\npaper", "www.example.com/paper"],
  ["DOI: 10.1234/\nabcdef", "DOI: 10.1234/abcdef"],
  ["(https://doi.org/\n10.1234/\nabcdef)", "(https://doi.org/10.1234/abcdef)"],
  ["input /\noutput", "input / output"],
  [
    "See https://host/page and/or\nother text",
    "See https://host/page and/or other text",
  ],
  ["https://host/\n\nNext paragraph", "https://host/\n\nNext paragraph"],
])(
  "preserves URL slash wraps without joining ordinary prose: %j",
  (input, expected) => {
    expect(reflowPDFQuote(input)).toBe(expected);
  },
);
