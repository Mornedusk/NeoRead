// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { it, expect, vi } from "vitest";
import type { Annotation, TranslationBlock } from "@neoread/core";
import MathFormula from "../chat/MathFormula";
import { compileMath, type Expression } from "../chat/compile-math";
import { translatedSelection } from "./selection";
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
    sentences: [
      { source: "a", target: "A " },
      { source: "x", target: "$x^2$" },
      { source: "b", target: " B" },
    ],
  };
  const mount = (value: string) =>
    act(async () =>
      root.render(
        <div data-translation-block="a">
          <span data-sentence="0">A </span>
          <span data-sentence="1">
            <MathFormula value={value} display={false} />
          </span>
          <span data-sentence="2"> B</span>
        </div>,
      ),
    );
  try {
    await mount("x^2");
    expect(host.querySelector("[aria-busy]")).toBeTruthy();
    const range = document.createRange();
    const tail = host.querySelector('[data-sentence="2"]')!.lastChild!;
    Object.assign(range, { getBoundingClientRect: () => new DOMRect() });
    range.selectNodeContents(host.querySelector("[data-tex]")!);
    expect(range.toString().trim()).toBeTruthy();
    const select = () =>
      translatedSelection(host, range, [block], [translation])!.selection
        .location;
    const atom = select();
    expect(atom.translation).toMatchObject({
      sentenceIndexes: [1],
      start: 2,
      end: 7,
    });
    range.selectNodeContents(host.firstChild!);
    expect(select().translation?.sentenceIndexes).toEqual([0, 1, 2]);
    range.setStart(tail, 1);
    range.setEnd(tail, 2);
    const { location } = translatedSelection(
      host,
      range,
      [block],
      [translation],
    )!.selection;
    await act(async () => reply(compileMath(request)));
    expect(host.querySelector(".katex-mathml")).toBeTruthy();
    const [mark] = translatedAnnotationRanges(
      host,
      [{ location } as Annotation],
      [translation],
    );
    expect(mark.range.toString()).toBe("B");
    expect(
      translatedAnnotationRanges(
        host,
        [{ location: atom } as Annotation],
        [translation],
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
