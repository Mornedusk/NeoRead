// @vitest-environment jsdom
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { PDFBlock, TranslationBlock } from "@neoread/core";
import { TranslationHover } from "./translation-block-actions";
import { defaultPolicy, resolveBlockPresentation } from "./blocks/presentation";
import { paragraphTools } from "./paragraph-tools";

const bounds = { x: 0, y: 0, width: 1, height: 1 };
const table: PDFBlock = {
  id: "p1-b2",
  page: 1,
  label: "table",
  text: "cells",
  image: "assets/p1-b2.png",
  caption: "Table 2. Results.",
  bounds,
};
const pane = document.createElement("div");
const row = document.createElement("section");
pane.append(row);
document.body.append(pane);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// The capsule carries the paragraph's own actions, and follows its state
// while the pointer stays on it: a failed table offers a retry, which goes
// away once the conversion is queued.
it("shows and refreshes a paragraph's tools in the hover capsule", async () => {
  const caption: TranslationBlock = {
    blockId: table.id,
    sourceHash: "caption",
    status: "complete",
    sentences: [{ source: "Table 2. Results.", target: "表 2. 结果。" }],
    table: { source: "image", status: "failed", error: "表格识别失败" },
  };
  let translation = caption;
  const convert = vi.fn();
  const hover = new TranslationHover<PDFBlock>(
    () => {},
    () => {},
    (block) =>
      paragraphTools(
        resolveBlockPresentation(block, translation, defaultPolicy),
        {
          retry: () => {},
          convertAsset: convert,
        },
      ),
  );
  const label = () =>
    [...pane.querySelectorAll("[data-block-action]")].map((button) =>
      button.getAttribute("aria-label"),
    );
  await act(async () => hover.set(row, table));
  expect(label()).toEqual([
    "重试表格",
    "重新翻译此段",
    "批注此图",
    "放大查看原图",
    "复制图片",
    "AI 解释此图",
  ]);
  await act(async () =>
    pane.querySelector<HTMLButtonElement>('[aria-label="重试表格"]')!.click(),
  );
  expect(convert).toHaveBeenCalledOnce();
  translation = { ...caption, table: { source: "image", status: "pending" } };
  await act(async () => hover.refresh());
  expect(label()).not.toContain("重试表格");
  hover.destroy();
});

it.each([
  ["display_formula", "复制 LaTeX", "$$\nx=1\n\\tag*{(1)}\n$$\n"],
  ["table", "复制 Markdown", "| X | Y |\n| --- | --- |\n| 1 | 2 |\n"],
])(
  "copies the current %s source without changing its markup",
  async (label, title, source) => {
    const writeClipboardText = vi.fn(async () => {});
    vi.stubGlobal("neoreadDesktop", { writeClipboardText });
    const block = { ...table, label, text: "  " };
    let translation: TranslationBlock = {
      blockId: block.id,
      sourceHash: "source",
      status: "complete",
      sentences: [],
    };
    const hover = new TranslationHover<PDFBlock>(
      () => {},
      () => {},
      (current) =>
        paragraphTools(
          resolveBlockPresentation(current, translation, defaultPolicy),
          { retry: () => {} },
        ),
    );
    const button = () =>
      pane.querySelector<HTMLButtonElement>('[aria-label="' + title + '"]');
    try {
      await act(async () => hover.set(row, block));
      expect(button()).toBeNull();
      for (const text of ["old", source]) {
        translation =
          label === "table"
            ? {
                ...translation,
                table: { source: "image", status: "complete", markdown: text },
              }
            : { ...translation, formulaMarkdown: text };
        await act(async () => hover.refresh());
        expect(button()).not.toBeNull();
      }
      const copy = button()!;
      await act(async () => copy.click());
      expect(writeClipboardText).toHaveBeenCalledExactlyOnceWith(source);
      expect(copy.getAttribute("aria-label")).toBe("已复制");
    } finally {
      hover.destroy();
    }
  },
);
