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
    sentences: [{ source: "a", target: "A $x^2$ B" }],
  };
  const mount = (value: string) =>
    act(async () =>
      root.render(
        <div data-translation-block="a">
          <span data-sentence="0">
            A <MathFormula value={value} display={false} /> B
          </span>
        </div>,
      ),
    );
  try {
    await mount("x^2");
    expect(host.querySelector("[aria-busy]")).toBeTruthy();
    const range = document.createRange();
    const tail = host.querySelector("[data-sentence]")!.lastChild!;
    range.setStart(tail, 1);
    range.setEnd(tail, 2);
    Object.assign(range, { getBoundingClientRect: () => new DOMRect() });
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
