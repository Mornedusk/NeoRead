// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { it, expect, vi } from "vitest";
import type { Annotation, TranslationBlock } from "@neoread/core";
import MathFormula from "../chat/MathFormula";
import { compileMath, type Expression } from "../chat/compile-math";
import { logicalSelection } from "./logical-selection";
import { readingSelection } from "./selection";
import { translatedAnnotationRanges } from "./annotations";

it("restores the selected suffix through a delayed worker commit and a failed replacement", async () => {
  let reply!: (html: string | null) => void;
  let request!: Expression;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "Worker",
    class {
      onmessage!: (event: { data: string | null }) => void;
      postMessage(value: Expression) {
        request = value;
        reply = (data) => this.onmessage({ data });
      }
    },
  );
  const host = document.createElement("div");
  const root = createRoot(host);
  const block = {
    id: "a",
    page: 1,
    label: "text",
    text: "a",
    bounds: { x: 0, y: 0, width: 1, height: 1 },
  };
  const translation: TranslationBlock = {
    blockId: "a",
    sourceHash: "h",
    status: "complete",
    target: "A $x^2$ B",
  };
  const mount = (value: string) =>
    act(async () =>
      root.render(
        <div data-translation-block="a">
          <span data-piece="0">A </span>
          <span data-piece="1">
            <MathFormula value={value} display={false} />
          </span>
          <span data-piece="2"> B</span>
        </div>,
      ),
    );
  try {
    await mount("x^2");
    expect(host.querySelector("[aria-busy]")).toBeTruthy();
    const range = document.createRange();
    const tail = host.querySelector('[data-piece="2"]')!.lastChild!;
    Object.assign(range, { getBoundingClientRect: () => new DOMRect() });
    range.selectNodeContents(host.querySelector("[data-tex]")!);
    expect(range.toString().trim()).toBeTruthy();
    const rows = new Map([["a", host]]),
      translations = new Map([["a", translation]]);
    const select = () =>
      readingSelection(
        host,
        range,
        logicalSelection(host, range, [block], translations),
        translations,
      )!.location;
    const atom = select();
    expect(atom.translation?.ranges[0]).toMatchObject({
      start: 2,
      end: 7,
      quote: "$x^2$",
    });
    range.selectNodeContents(host.firstChild!);
    expect(select().translation?.ranges[0].quote).toBe(translation.target);
    range.setStart(tail, 1);
    range.setEnd(tail, 2);
    const location = select();
    await act(async () => reply(compileMath(request)));
    expect(host.querySelector(".katex-mathml")).toBeTruthy();
    const [mark] = translatedAnnotationRanges(
      rows,
      { location } as Annotation,
      translations,
    );
    expect(mark.range.toString()).toBe("B");
    expect(
      translatedAnnotationRanges(
        rows,
        { location: atom } as Annotation,
        translations,
      )[0].range.toString(),
    ).toContain("x");
    await mount("invalid");
    await act(async () => reply(null));
    expect(host.querySelector("[data-tex]")?.getAttribute("data-tex")).toBe(
      "invalid",
    );
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
