// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PDFBlock, TranslationBlock } from "@neoread/core";
import { MessageMarkdown } from "../chat/MessageMarkdown";
import { figureTarget } from "../readers/figure-references";
import { logicalSelection } from "./logical-selection";
import { reflowBlockText } from "./reflow";
import { readFileSync } from "node:fs";
import { readingSelection } from "./selection";
import { defaultPolicy } from "./blocks/presentation";
import { TranslationText } from "./TranslationText";
import example from "../../../server/internal/neoread/example-paper/paper.json";
import "../chat/MathFormula";
import cases from "../../../server/internal/neoread/testdata/target_projection.json";
import { blockTextCoordinates } from "./formula-coordinates";
it.each(cases)(
  "matches the Go UTF-16 projection for $target",
  async ({ target, visible, start, end, quote }) => {
    await render(paragraph, { ...complete, target });
    const body = host.querySelector<HTMLElement>("[data-translation-block]")!;
    const p = blockTextCoordinates(body);
    expect(p.text).toBe(visible);
    expect(p.text.slice(start, end)).toBe(quote);
    const ranges = p.restore(start, end);
    expect(ranges).toHaveLength(1);
    expect(p.project(ranges[0])).toEqual({ start, end, quote });
  },
);

let host: HTMLDivElement, root: Root;
const nearby = new Map<Element, (visible: boolean) => void>();
beforeEach(() => {
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(private callback: IntersectionObserverCallback) {}
      observe(node: Element) {
        nearby.set(node, (isIntersecting) =>
          this.callback(
            [{ isIntersecting } as IntersectionObserverEntry],
            this as unknown as IntersectionObserver,
          ),
        );
      }
      takeRecords() {
        return [];
      }
      disconnect() {}
    },
  );
});
function loadCrop(image: HTMLImageElement) {
  Object.defineProperty(image, "clientWidth", { value: 300 });
  nearby.get(image)!(true);
  vi.advanceTimersByTime(150);
}
const base: PDFBlock = {
  id: "p1-b1",
  page: 1,
  label: "table",
  text: "INTERNAL CELLS 66.7 58.6",
  image: "assets/p1-b1.png",
  bounds: { x: 0, y: 0, width: 1, height: 1 },
};

it("renders the bundled dot product as math while retaining its original PDF anchor", async () => {
  const translation = example.translations.find(
    (item) => item.blockId === "p4-b12",
  ) as TranslationBlock;
  await act(async () =>
    root.render(
      <TranslationText
        policy={{ ...defaultPolicy, reflow: true }}
        documentId="doc"
        retry={vi.fn()}
        block={{
          ...base,
          id: translation.blockId,
          label: "text",
          image: undefined,
        }}
        translation={translation}
      />,
    ),
  );
  const sentence = host.querySelector("[data-reflow-source]")!;
  expect(sentence.textContent).toContain("∑");
  expect(host.textContent).toContain("variance 1. Then their dot product");
  expect(sentence.querySelector(".katex-error")).toBeNull();
});

it("renders every bundled mathematical source sentence without broken LaTeX", async () => {
  const translations = example.translations.filter(
    (item) => "sourceMarkdown" in item && item.sourceMarkdown?.includes("$"),
  ) as TranslationBlock[];
  await act(async () =>
    root.render(
      <>
        {translations.map((translation) => (
          <TranslationText
            policy={{ ...defaultPolicy, reflow: true }}
            documentId="doc"
            retry={vi.fn()}
            key={translation.blockId}
            block={{
              ...base,
              id: translation.blockId,
              label: "text",
              image: undefined,
            }}
            translation={translation}
          />
        ))}
      </>,
    ),
  );
  expect(translations.length).toBeGreaterThan(0);
  for (const translation of translations) {
    const body = host.querySelector(
      '[data-reflow-source="' + translation.blockId + '"]',
    )!;
    expect(body.querySelector(".katex"), translation.blockId).not.toBeNull();
    expect(body.querySelector(".katex-error")).toBeNull();
  }
});
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  await import("../chat/MessageMarkdown");
  await import("./FormulaFragment");
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(async () => {
  vi.useRealTimers();
  nearby.clear();
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});
async function render(
  block: PDFBlock,
  translation?: TranslationBlock,
  formulaNumber?: string,
) {
  await act(async () =>
    root.render(
      <TranslationText
        block={block}
        formulaNumber={formulaNumber}
        translation={translation}
        documentId="doc"
        retry={() => {}}
      />,
    ),
  );
  for (
    let i = 0;
    i < 80 &&
    host.querySelector(".translation-formula") == null &&
    translation?.formulaMarkdown;
    i++
  ) {
    if (
      host.querySelector("img") &&
      translation.formulaMarkdown.includes("\\unknown")
    )
      break;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 25));
    });
  }
}
it.each(["table", "chart", "image"])(
  "keeps %s body out of the translation view",
  async (label) => {
    await render({ ...base, label });
    expect(host.querySelector("img")).not.toBeNull();
    expect(host.textContent).not.toContain("INTERNAL");
    expect(host.textContent).not.toContain("正在翻译");
  },
);
it("renders only the translated caption alongside the table image", async () => {
  const caption = "Table 5. Results.";
  await render(
    { ...base, caption },
    {
      blockId: base.id,
      sourceHash: "test",
      status: "complete",
      target: "表 5. 结果。",
    },
  );
  expect(host.querySelector("img")).not.toBeNull();
  expect(host.textContent).toContain("表 5. 结果。");
  expect(host.textContent).not.toContain("INTERNAL");
});

it.each(["text", "display_formula", "table"])(
  "keeps the %s fallback crop read-only",
  async (label) => {
    await act(async () =>
      root.render(
        <TranslationText
          block={{ ...base, text: "", label, ocr: label === "text" }}
          documentId="doc"
          retry={() => {}}
          onPreview={vi.fn()}
        />,
      ),
    );
    expect(host.querySelector("img")).toBeTruthy();
    expect(host.querySelector("img")!.closest("button")).toBeNull();
  },
);
it("inserts the formula-only Markdown at the formula block", async () => {
  await render(
    { ...base, label: "display_formula" },
    {
      blockId: base.id,
      sourceHash: "formula",
      status: "complete",
      target: "",
      formulaMarkdown: "$$\nS(i,j)=\\frac{1}{2}\\log p_R(j\\mid i)\n$$\n",
    },
  );
  for (let i = 0; i < 80 && !host.querySelector(".katex-display"); i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 25));
    });
  }
  expect(host.querySelector(".katex-display")).not.toBeNull();
  expect(host.querySelector(".katex-error")).toBeNull();
  expect(host.querySelector("img")).toBeNull();
});
it.each(["$   $", "$\n\\unknowncommand{x}\n$\n"])(
  "retains the original formula image for invalid LaTeX %s",
  async (formulaMarkdown) => {
    await render(
      { ...base, label: "display_formula" },
      {
        blockId: base.id,
        sourceHash: "formula",
        status: "complete",
        target: "",
        formulaMarkdown,
      },
    );
    expect(host.querySelector("img")).not.toBeNull();
    expect(host.querySelector(".katex-error")).toBeNull();
    expect(host.querySelector(".translation-formula")).toBeNull();
  },
);

it.each(["$$\n x=1\n$$", "$$\n\\unknowncommand{x}\n$$", ""])(
  "keeps the equation number in the formula row: %s",
  async (formulaMarkdown) => {
    await render(
      { ...base, label: "display_formula" },
      formulaMarkdown
        ? {
            blockId: base.id,
            sourceHash: "formula",
            status: "complete",
            target: "",
            formulaMarkdown,
          }
        : undefined,
      "(6)",
    );
    const row = host.querySelector(".translation-formula-row");
    expect(row?.querySelector(".translation-formula-number")?.textContent).toBe(
      "(6)",
    );
    expect(row?.querySelector(".translation-formula-content")).not.toBeNull();
    expect(host.querySelectorAll(".translation-formula-number")).toHaveLength(
      1,
    );
    expect(
      host.querySelector("details .translation-formula-number"),
    ).toBeNull();
  },
);

it("shows the converted equation number once, ahead of a paired block", async () => {
  await render(
    { ...base, label: "display_formula" },
    {
      blockId: base.id,
      sourceHash: "formula",
      status: "complete",
      target: "",
      formulaMarkdown: "$$\nx=1\n\\tag*{\\{B5\\}}\n$$\n",
    },
    "\uE001\uE002",
  );
  for (let i = 0; i < 80 && !host.querySelector(".katex-display"); i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 25));
    });
  }
  expect(host.querySelector(".katex-display")).not.toBeNull();
  const numbers = host.querySelectorAll(".translation-formula-number");
  expect([...numbers].map((n) => n.textContent)).toEqual(["{B5}"]);
  expect(host.querySelector(".katex-display")?.textContent).not.toContain("B5");
});

it("replaces the formula image placeholder when an asynchronous result arrives", async () => {
  const block = { ...base, label: "display_formula" };
  await render(
    block,
    {
      blockId: block.id,
      sourceHash: "formula",
      status: "running",
      target: "",
    },
    "(6)",
  );
  expect(host.querySelector(".translation-formula-row img")).not.toBeNull();
  expect(host.textContent).toContain("公式识别中");
  await render(
    block,
    {
      blockId: block.id,
      sourceHash: "formula",
      status: "complete",
      target: "",
      formulaMarkdown: "$$x=1$$",
    },
    "(6)",
  );
  expect(host.querySelector(".translation-formula-row .katex")).not.toBeNull();
  expect(host.querySelector(".translation-formula-row img")).toBeNull();
  expect(host.textContent).not.toContain("公式识别中");
  expect(host.querySelector(".translation-formula-number")?.textContent).toBe(
    "(6)",
  );
});
it("retains the placeholder and exposes an independent retry after failure", async () => {
  const retry = vi.fn();
  await act(async () =>
    root.render(
      <TranslationText
        block={{ ...base, label: "display_formula" }}
        translation={{
          blockId: base.id,
          sourceHash: "formula",
          status: "failed",
          target: "",
          error: "图片识别失败",
        }}
        documentId="doc"
        retry={retry}
      />,
    ),
  );
  expect(host.querySelector("img")).not.toBeNull();
  expect(host.textContent).toContain("图片识别失败");
  await act(async () => host.querySelector("button")?.click());
  expect(retry).toHaveBeenCalledOnce();
});
it.each(["text", "display_formula"])(
  "retains the previous %s result with a visible error and retry after replacement fails",
  async (label) => {
    const retry = vi.fn();
    const previous: TranslationBlock = {
      blockId: base.id,
      sourceHash: "previous",
      status: "failed",
      target: label === "text" ? "旧译文" : "",
      formulaMarkdown: label === "display_formula" ? "$$x=1$$" : undefined,
      error: "重译失败",
    };
    await act(async () =>
      root.render(
        <TranslationText
          block={{
            ...base,
            label,
            image: label === "text" ? undefined : base.image,
          }}
          translation={previous}
          documentId="doc"
          retry={retry}
        />,
      ),
    );
    if (label === "text") {
      expect(host.querySelector(".translation-target")?.textContent).toContain(
        "旧译文",
      );
    } else {
      expect(host.querySelector(".katex")).not.toBeNull();
    }
    expect(host.querySelector('[role="status"]')?.textContent).toContain(
      "重译失败",
    );
    const button = host.querySelector<HTMLButtonElement>(
      `button[aria-label="${label === "text" ? "重新翻译此段" : "重试公式"}"]`,
    );
    expect(button).toBeTruthy();
    await act(async () => button!.click());
    expect(retry).toHaveBeenCalledOnce();
  },
);

it.each([
  ["image", 0.4, (100 * 0.4) / 0.75],
  ["chart", 0.85, 100],
  ["display_formula", 0.08, (100 * 0.08) / 0.75],
  ["table", 0.75, 100],
] as const)(
  "reserves the %s crop at page width %s before and after decoding",
  async (label, width, percent) => {
    vi.stubGlobal("devicePixelRatio", 2);
    const renderImage = vi.fn(
      (_id: string, _width: number, receive: (url: string) => void) => {
        receive("blob:sharp");
        return () => {};
      },
    );
    await act(async () =>
      root.render(
        <TranslationText
          block={{
            ...base,
            label,
            bounds: { ...base.bounds, width, height: 0.2 },
          }}
          pageRatio={0.75}
          documentId="doc"
          retry={() => {}}
          renderImage={renderImage}
        />,
      ),
    );
    const image = host.querySelector("img")!;
    expect(image.hasAttribute("src")).toBe(false);
    const { aspectRatio, width: reserved, minWidth } = image.style;
    expect(parseFloat(aspectRatio)).toBeCloseTo((0.75 * width) / 0.2);
    expect(parseFloat(reserved)).toBeCloseTo(percent);
    expect(minWidth).toContain("160px");
    Object.defineProperty(image, "clientWidth", { value: 300 });
    await act(async () => nearby.get(image)!(true));
    expect(renderImage).toHaveBeenCalledWith(
      "p1-b1",
      600,
      expect.any(Function),
    );
    expect(image.getAttribute("src")).toBe("blob:sharp");
    await act(async () => {
      image.dispatchEvent(new Event("load"));
    });
    expect(renderImage).toHaveBeenCalledTimes(1);
    expect(image.style.aspectRatio).toBe(aspectRatio);
    expect(image.style.width).toBe(reserved);
    expect(image.style.minWidth).toBe(minWidth);
  },
);

it("replaces an old sharp image after a full layout reparse", async () => {
  vi.useFakeTimers();
  const renderImage = vi.fn(
    (_id: string, _width: number, receive: (url: string) => void) => {
      receive("blob:old-sharp");
      return () => {};
    },
  );
  const draw = async (image: string) =>
    act(async () =>
      root.render(
        <TranslationText
          block={{ ...base, image }}
          documentId="doc"
          retry={() => {}}
          renderImage={renderImage}
        />,
      ),
    );
  await draw("assets/p1-b1.png");
  const old = host.querySelector("img")!;
  Object.defineProperty(old, "naturalWidth", { value: 480 });
  await act(async () => loadCrop(old));
  expect(old.getAttribute("src")).toBe("blob:old-sharp");
  await draw("assets/0123456789abcdef0123456789abcdef_p1-b1.png");
  const image = host.querySelector("img")!;
  expect(image).not.toBe(old);
  expect(image.hasAttribute("src")).toBe(false);
});

it("renders the image again after the reading theme changes", async () => {
  vi.useFakeTimers();
  const renderImage = vi.fn(
    (_id: string, _width: number, receive: (url: string) => void) => {
      receive("blob:sharp");
      return () => {};
    },
  );
  const draw = async (imageTheme: string) =>
    act(async () =>
      root.render(
        <TranslationText
          block={base}
          documentId="doc"
          retry={() => {}}
          renderImage={renderImage}
          imageTheme={imageTheme}
        />,
      ),
    );
  await draw("light");
  const original = host.querySelector("img")!;
  Object.defineProperty(original, "naturalWidth", { value: 480 });
  await act(async () => loadCrop(original));
  await draw("dark:soft");
  const dark = host.querySelector("img")!;
  expect(dark).not.toBe(original);
  Object.defineProperty(dark, "naturalWidth", { value: 480 });
  await act(async () => loadCrop(dark));
  expect(renderImage).toHaveBeenCalledTimes(2);
});

const paragraph: PDFBlock = {
  ...base,
  text: "A sentence.",
  label: "text",
  image: undefined,
};
const mismatch = "重新解析后匹配错误，需要重新翻译";
it.each([
  ["a PDF paragraph", paragraph, "重新翻译此段"],
  ["an image formula", { ...base, label: "display_formula" }, "重试公式"],
] as const)(
  "shows the reparse mismatch error for %s instead of a running placeholder",
  async (_, block, label) => {
    const retry = vi.fn();
    await act(async () =>
      root.render(
        <TranslationText
          block={block}
          translation={{
            blockId: block.id,
            sourceHash: "new",
            status: "failed",
            target: "",
            error: mismatch,
          }}
          documentId="doc"
          retry={retry}
        />,
      ),
    );
    expect(host.querySelector('[role="status"]')?.textContent).toContain(
      mismatch,
    );
    expect(host.textContent).not.toMatch(/翻译中|公式识别中/);
    // The action is an icon in the paragraph's capsule, named by its label.
    const button = host.querySelector<HTMLButtonElement>("button")!;
    expect(button.getAttribute("aria-label")).toBe(label);
    expect(button.textContent).toBe("");
    await act(async () => button.click());
    expect(retry).toHaveBeenCalledOnce();
  },
);

const complete: TranslationBlock = {
  blockId: paragraph.id,
  sourceHash: "h",
  status: "complete",
  target: "一句话。",
};
it("keeps nested inline and display scripts entirely in KaTeX in chat and reflow", async () => {
  const formulas = [
    String.raw`W_i^Q \in \mathbb{R}^{d_{\text{model}} \times d_k}`,
    String.raw`n_e = 2.5 \times 10^{10}\ \mathrm{cm}^{-3}`,
  ];
  const text =
    formulas.map((f) => "$" + f + "$").join(" and ") +
    "\n\n$$\n" +
    formulas[0] +
    "\n$$";
  await act(async () =>
    root.render(
      <>
        <MessageMarkdown content={text} citationBlockId="chat" />
        <TranslationText
          policy={{ ...defaultPolicy, reflow: true }}
          documentId="doc"
          retry={vi.fn()}
          block={{ ...paragraph, text }}
          onCitation={vi.fn()}
        />
      </>,
    ),
  );
  expect(
    Array.from(
      host.querySelectorAll<HTMLElement>("[data-tex]"),
      (n) => n.dataset.tex,
    ),
  ).toEqual([...formulas, formulas[0], ...formulas, formulas[0]]);
  expect(host.querySelectorAll(".katex")).toHaveLength(6);
  expect(host.querySelectorAll(".katex-display")).toHaveLength(2);
  expect(host.querySelector(".katex-error, sup, sub, a")).toBeNull();
});

it("offers a completed paragraph's retranslation outside its selectable text", async () => {
  const retry = vi.fn();
  await act(async () =>
    root.render(
      <TranslationText
        block={paragraph}
        translation={complete}
        documentId="doc"
        retry={retry}
      />,
    ),
  );
  const button = host.querySelector<HTMLElement>(
    'button[aria-label="重新翻译此段"]',
  )!;
  expect(button.closest(".translation-target")).toBeNull();
  expect(host.querySelector("[data-translation-block]")?.textContent).toBe(
    "一句话。",
  );
  await act(async () => button.click());
  expect(retry).toHaveBeenCalledOnce();
});

it("hides translation actions in source-only reflow", async () => {
  await act(async () =>
    root.render(
      <TranslationText
        block={paragraph}
        translation={complete}
        documentId="doc"
        retry={() => {}}
        policy={{ ...defaultPolicy, reflow: true, translate: false }}
      />,
    ),
  );
  expect(host.textContent).toBe("A sentence.");
  expect(host.querySelector("button")).toBeNull();
});

it.each([
  [true, "翻译此段"],
  [false, undefined],
])(
  "lets a pending paragraph be requested only while paused (%s)",
  async (paused, label) => {
    const retry = vi.fn();
    await act(async () =>
      root.render(
        <TranslationText
          block={paragraph}
          translation={{ ...complete, status: "pending", target: "" }}
          documentId="doc"
          retry={retry}
          policy={{ ...defaultPolicy, paused }}
        />,
      ),
    );
    const button = host.querySelector("button");
    expect(button?.getAttribute("aria-label") ?? undefined).toBe(label);
    await act(async () => button?.click());
    expect(retry).toHaveBeenCalledTimes(paused ? 1 : 0);
  },
);

const tableMarkdown = "| Model | BLEU |\n| --- | --- |\n| Base | 27.3 |\n";
async function renderTable(
  block: PDFBlock,
  translation: TranslationBlock,
  retry = () => {},
) {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  await act(async () =>
    root.render(
      <TranslationText
        block={block}
        translation={translation}
        documentId="doc"
        retry={retry}
      />,
    ),
  );
  await vi.waitFor(() =>
    expect(host.querySelector(".translation-table table, img")).not.toBeNull(),
  );
}

it("replaces a captioned table image with its Markdown table and keeps the caption", async () => {
  await renderTable(
    { ...base, caption: "Table 2. Results." },
    {
      blockId: base.id,
      sourceHash: "caption",
      status: "complete",
      target: "表 2. 结果。",
      table: { source: "image", status: "complete", markdown: tableMarkdown },
    },
  );
  expect(host.querySelector("img")).toBeNull();
  expect(host.querySelector(".translation-table td")?.textContent).toBe("Base");
  expect(host.textContent).toContain("表 2. 结果。");
  expect(host.querySelectorAll('[role="separator"]')).toHaveLength(2);
});

it("keeps a captioned table's conversion status apart from its caption", async () => {
  const retry = vi.fn();
  await renderTable(
    { ...base, caption: "Table 2. Results." },
    {
      blockId: base.id,
      sourceHash: "caption",
      status: "complete",
      target: "表 2. 结果。",
      table: { source: "image", status: "failed", error: "表格识别失败" },
    },
    retry,
  );
  expect(host.querySelector("img")).not.toBeNull();
  expect(host.textContent).toContain("表 2. 结果。");
  expect(host.textContent).toContain("表格识别失败");
  const button = host.querySelector<HTMLButtonElement>(
    'button[aria-label="重试表格"]',
  );
  await act(async () => button?.click());
  expect(retry).toHaveBeenCalledOnce();
});

it.each([
  ["pending", "表格识别中…", undefined],
  ["idle", "", "识别表格"],
] as const)(
  "shows a captionless %s table by its record status",
  async (status, text, button) => {
    await renderTable(base, {
      blockId: base.id,
      sourceHash: "image",
      status,
      target: "",
      table: { source: "image" },
    });
    expect(host.querySelector("img")).not.toBeNull();
    expect(host.querySelector(".translation-table-status")?.textContent).toBe(
      text || undefined,
    );
    expect(host.querySelector(`button[aria-label="识别表格"]`) !== null).toBe(
      !!button,
    );
  },
);

it("resizes one table column from its handle", async () => {
  await renderTable(base, {
    blockId: base.id,
    sourceHash: "image",
    status: "complete",
    target: "",
    table: { source: "image", markdown: tableMarkdown },
  });
  const cells = host.querySelectorAll<HTMLElement>("tr:first-child > *");
  cells.forEach((cell, i) => {
    cell.getBoundingClientRect = () =>
      ({ width: 100 + i * 20, right: 100 * (i + 1) }) as DOMRect;
  });
  const handle = host.querySelector<HTMLElement>('[role="separator"]')!;
  await act(async () =>
    handle.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
    ),
  );
  const cols = [...host.querySelectorAll("col")].map((col) => col.style.width);
  expect(cols).toEqual(["116px", "120px"]);
  expect(host.querySelector("table")?.style.tableLayout).toBe("fixed");
  expect(host.querySelector("table")?.hasAttribute("data-resized")).toBe(true);
});

it.each([
  [
    "complete",
    { source: "image", status: "complete", markdown: tableMarkdown },
  ],
  ["failed", { source: "image", status: "failed", error: "表格识别失败" }],
] as const)(
  "shows the %s table's original image when tables show originals",
  async (_, table) => {
    await act(async () =>
      root.render(
        <TranslationText
          block={{ ...base, caption: "Table 2. Results." }}
          translation={{
            blockId: base.id,
            sourceHash: "caption",
            status: "complete",
            target: "表 2. 结果。",
            table,
          }}
          documentId="doc"
          retry={() => {}}
          policy={{ ...defaultPolicy, tableOriginal: true }}
        />,
      ),
    );
    expect(host.querySelector("img")).not.toBeNull();
    expect(host.querySelector(".translation-table")).toBeNull();
    expect(host.querySelector(".translation-table-status")).toBeNull();
    expect(host.querySelector('button[aria-label="重试表格"]')).toBeNull();
    expect(host.textContent).toContain("表 2. 结果。");
  },
);

it.each([
  ["complete", "$$\nx=1\n\\tag*{(3)}\n$$\n"],
  ["failed", undefined],
] as const)(
  "shows the %s formula's original image when formulas show originals",
  async (status, formulaMarkdown) => {
    await act(async () =>
      root.render(
        <TranslationText
          block={{ ...base, label: "display_formula" }}
          translation={{
            blockId: base.id,
            sourceHash: "formula",
            status,
            target: "",
            formulaMarkdown,
            error: status === "failed" ? "公式识别失败" : undefined,
          }}
          documentId="doc"
          formulaNumber="(9)"
          retry={() => {}}
          policy={{ ...defaultPolicy, formulaOriginal: true }}
        />,
      ),
    );
    expect(host.querySelector("img")).not.toBeNull();
    expect(host.querySelector(".katex")).toBeNull();
    expect(host.textContent).not.toContain("公式识别失败");
    expect(host.querySelector('button[aria-label="重试公式"]')).toBeNull();
    expect(host.textContent).toContain(status === "complete" ? "(3)" : "(9)");
  },
);

it("does not repeat a merged equation number beside its original crop", async () => {
  await act(async () =>
    root.render(
      <TranslationText
        block={{ ...base, label: "display_formula" }}
        translation={{
          blockId: base.id,
          sourceHash: "formula",
          status: "complete",
          target: "",
          formulaMarkdown: "$$\nx=1\n\\tag*{(1)}\n$$\n",
        }}
        documentId="doc"
        retry={() => {}}
        policy={{ ...defaultPolicy, formulaOriginal: true }}
      />,
    ),
  );
  expect(host.querySelector("img")).not.toBeNull();
  expect(host.querySelector(".translation-formula-number")).toBeNull();
});

it("copies fallback formula text but never treats table text as Markdown", async () => {
  const writeClipboardText = vi.fn(async () => {});
  vi.stubGlobal("neoreadDesktop", { writeClipboardText });
  const text = "$x_i$";
  await render({ ...base, label: "inline_formula", text });
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[aria-label="复制 LaTeX"]')!.click(),
  );
  expect(writeClipboardText).toHaveBeenCalledExactlyOnceWith(text);
  await render({ ...base, label: "table", text });
  expect(host.querySelector('[aria-label="复制 Markdown"]')).toBeNull();
});

it.each(["reference", "reference_content"])(
  "keeps %s markers plain while linking citations in prose",
  async (label) => {
    const visit = vi.fn();
    await act(async () =>
      root.render(
        <>
          <TranslationText
            block={{ ...paragraph, label, text: "[1] Author. [2] Other." }}
            onCitation={visit}
            documentId="doc"
            retry={vi.fn()}
          />
          <TranslationText
            block={paragraph}
            onCitation={visit}
            documentId="doc"
            retry={vi.fn()}
            translation={{
              ...complete,
              target: "参见 [1]。",
            }}
          />
        </>,
      ),
    );
    expect(host.querySelectorAll(".translation-references li")).toHaveLength(2);
    expect(host.querySelector(".translation-references a")).toBeNull();
    expect(host.querySelectorAll("[data-translation-block]")).toHaveLength(1);
    const link = host.querySelector<HTMLAnchorElement>(
      ".translation-target a",
    )!;
    expect(link.textContent).toBe("1");
    link.click();
    expect(visit).toHaveBeenCalledWith(paragraph.id, "1");
  },
);

it.each([
  ["doc_title", '[role="heading"][aria-level="1"]'],
  ["paragraph_title", '[role="heading"][aria-level="2"]'],
  ["abstract", ".translation-abstract"],
  ["content", ".translation-target"],
  ["unknown_label", ".translation-target"],
  ["figure_title", ".translation-caption"],
  ["footnote", ".translation-footnote"],
  ["vision_footnote", ".translation-footnote"],
  ["aside_text", ".translation-footnote"],
])("renders %s with shared paragraph roots", async (label, selector) => {
  await act(async () =>
    root.render(
      <TranslationText
        block={{ ...paragraph, label }}
        translation={complete}
        policy={{ ...defaultPolicy, reflow: true }}
        retry={vi.fn()}
        documentId="doc"
      />,
    ),
  );
  expect(host.querySelector(selector)).toBeTruthy();
  expect(host.querySelector("[data-reflow-source]")?.textContent).toBe(
    "A sentence.",
  );
  expect(host.querySelector("[data-translation-block]")?.textContent).toBe(
    "一句话。",
  );
});

it.each([
  ["Figure 1.", "图 1"],
  ["Table 2.", "表 2"],
])(
  "emphasizes %s labels without changing the sentence text",
  async (source, target) => {
    const caption = source + " Results.";
    const text = target + " 结果。";
    await act(async () =>
      root.render(
        <TranslationText
          block={{ ...base, label: "chart", caption }}
          translation={{
            ...complete,
            target: text,
          }}
          policy={{ ...defaultPolicy, reflow: true }}
          retry={vi.fn()}
          documentId="doc"
        />,
      ),
    );
    expect(host.querySelector("[data-reflow-source] strong")?.textContent).toBe(
      source,
    );
    expect(
      host.querySelector("[data-translation-block] strong")?.textContent,
    ).toBe(target);
    expect(host.querySelector("[data-translation-block]")?.textContent).toBe(
      text,
    );
  },
);

it("uses the main table status for a whitespace-only caption", async () => {
  await act(async () =>
    root.render(
      <TranslationText
        block={{ ...base, caption: "  \n " }}
        translation={{
          ...complete,
          status: "idle",
          table: { source: "image", status: "failed" },
        }}
        policy={{ ...defaultPolicy, reflow: true }}
        retry={vi.fn()}
        documentId="doc"
      />,
    ),
  );
  expect(host.querySelector("[aria-label='识别表格']")).toBeTruthy();
  expect(
    host.querySelector(
      "[data-block-action='translate'], [data-translation-block], [data-reflow-source], .translation-caption",
    ),
  ).toBeNull();
  expect(host.textContent).not.toContain("INTERNAL");
});

it("treats an OCR crop as prose and a non-OCR crop as a captioned asset", async () => {
  const block = { ...base, label: "text", caption: "Figure 1. Caption." };
  await render({ ...block, ocr: true }, complete);
  expect(host.querySelector("img")).toBeNull();
  expect(host.querySelector("[data-translation-block]")?.textContent).toBe(
    "一句话。",
  );
  await render(block, complete);
  expect(host.querySelector("img")).toBeTruthy();
  expect(
    host.querySelector(".translation-caption [data-translation-block]")
      ?.textContent,
  ).toBe("一句话。");
});

it("keeps an unpaired formula number out of translation", async () => {
  await render(
    { ...paragraph, label: "formula_number", text: "(12)" },
    complete,
  );
  expect(host.textContent).toBe("(12)");
  expect(host.querySelector("[data-translation-block],button")).toBeNull();
});

it("never paints raw inline TeX during cold mount and preserves the source anchor", async () => {
  const source = "😀 $R^{n}$";
  await act(async () =>
    root.render(
      <TranslationText
        policy={{ ...defaultPolicy, reflow: true }}
        documentId="doc"
        retry={vi.fn()}
        block={{ ...paragraph, text: source }}
      />,
    ),
  );
  const sentence = host.querySelector(".reflow-source")!;
  expect(sentence.querySelector(".katex-html")?.textContent).toBe("Rn");
});

it("requests new device pixels when only the monitor changes", async () => {
  let change!: () => void;
  vi.stubGlobal("devicePixelRatio", 1);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: (_: string, fn: () => void) => (change = fn),
    removeEventListener: () => {},
  }));
  const render = vi.fn(() => () => {});
  await act(async () =>
    root.render(
      <TranslationText
        block={base}
        documentId="doc"
        retry={() => {}}
        renderImage={render}
      />,
    ),
  );
  const image = host.querySelector("img")!;
  Object.defineProperty(image, "clientWidth", { value: 360 });
  nearby.get(image)!(true);
  expect(render).toHaveBeenLastCalledWith(base.id, 360, expect.any(Function));
  vi.stubGlobal("devicePixelRatio", 2);
  change();
  expect(render).toHaveBeenLastCalledWith(base.id, 720, expect.any(Function));
});

const nativeMath = {
  ...base,
  label: "text",
  ocr: true,
  text: "😀 Let R3 be R3.",
};
const pendingMath = {
  ...complete,
  blockId: base.id,
  status: "pending" as const,
  target: "",
};

it.each(["FIG. 9.", "**FIG. 9.**"])(
  "renders %s as one OCR caption with native formula and paragraph roots",
  async (label) => {
    const first = "FIG. 9. n e profile for P rf = 1. ";
    const block = {
      ...nativeMath,
      label: "figure_title",
      bounds: { x: 0.1, y: 0.51, width: 0.6, height: 0.1 },
      text: first + "Next result.",
    };
    const body = String.raw`\(n_{e}\) profile for \(P_{rf} = 1\).`;
    const row = {
      ...complete,
      blockId: block.id,
      ocrText: label + " " + body + " Next result.",
      target: "**图 9.** 分布。下一项。",
    };
    await act(async () =>
      root.render(
        <TranslationText
          block={block}
          translation={row}
          policy={{ ...defaultPolicy, reflow: true }}
          documentId="doc"
          retry={vi.fn()}
          onCitation={vi.fn()}
        />,
      ),
    );
    expect(host.querySelector("img, .katex-error")).toBeNull();
    expect(host.textContent).not.toContain("**");
    const source = host.querySelector("[data-reflow-source]")!;
    expect(source.querySelector("strong")?.textContent).toBe("FIG. 9.");
    expect(
      host.querySelector("[data-translation-block] strong")?.textContent,
    ).toBe("图 9.");
    expect(source.querySelectorAll(".katex")).toHaveLength(2);
    const atoms = source.querySelectorAll("[data-tex]");
    expect(Array.from(atoms, (a) => a.getAttribute("data-tex"))).toEqual([
      "n_{e}",
      "P_{rf} = 1",
    ]);
    const panel = {
      ...base,
      id: "panel",
      label: "chart",
      bounds: { x: 0.1, y: 0.1, width: 0.6, height: 0.4 },
    };
    expect(figureTarget([panel, block], "9")).toBe(panel);
  },
);

it("keeps OCR crops private until an empty scan needs a placeholder", async () => {
  await render(nativeMath, pendingMath);
  expect(host.querySelector("img")).toBeNull();
  expect(host.querySelector("[data-reflow-source]")?.textContent).toBe(
    nativeMath.text,
  );
  const scan = { ...nativeMath, text: "  " };
  await render(scan, pendingMath);
  expect(host.querySelector("img")).toBeTruthy();
  const recognized = {
    ...pendingMath,
    ocrText: String.raw`Let \(x^2\) be positive.`,
  };
  await render(scan, recognized);
  expect(host.querySelector("img")).toBeNull();
  expect(host.querySelector("[data-reflow-source]")?.textContent).toContain(
    "Let",
  );
  expect(host.querySelector(".katex")).toBeTruthy();
});

it("renders Fortney math fragments once per worker key and isolates invalid TeX", async () => {
  const { compileMath } = await import("../chat/compile-math");
  const post = vi.fn(compileMath);
  vi.stubGlobal(
    "Worker",
    class {
      onmessage!: (event: { data: string | null }) => void;
      postMessage(expression: Parameters<typeof compileMath>[0]) {
        queueMicrotask(() => this.onmessage({ data: post(expression) }));
      }
    },
  );
  const ocrText = String.raw`Question 2.19 \(\mathbb{R}^3\) [12].

\[v_1 = \begin{bmatrix} 5 \\ 12 \end{bmatrix}\]

Question 2.25 \(2\frac{\partial}{\partial x}\) and \(2\frac{\partial}{\partial x}\) \(\unknownFortney\).`;
  const row = { ...pendingMath, ocrText };
  const onCitation = vi.fn();
  await act(async () =>
    root.render(
      <TranslationText
        policy={{ ...defaultPolicy, reflow: true }}
        documentId="doc"
        retry={vi.fn()}
        block={nativeMath}
        translation={row}
        onCitation={onCitation}
      />,
    ),
  );
  expect(host.querySelectorAll(".katex")).toHaveLength(4);
  expect(host.querySelectorAll(".katex-display")).toHaveLength(1);
  expect(
    post.mock.calls.filter(([e]) => e.value.includes("partial")),
  ).toHaveLength(1);
  expect(host.querySelectorAll("a")).toHaveLength(1);
  host.querySelector("a")!.click();
  expect(onCitation).toHaveBeenCalledOnce();
  expect(host.innerText ?? host.textContent).not.toContain("\\unknownFortney");
});

it("reserves only one inline gap when a TOC leader collapses", () => {
  const css = readFileSync(`${import.meta.dirname}/translation.css`, "utf8");
  const rule = (name: string) => css.split("." + name + " {")[1].split("}")[0];
  expect(rule("toc-row")).toContain("display: flex");
  expect(rule("toc-row")).not.toContain("gap:");
  expect(rule("toc-leader")).toContain("min-width: 0");
  expect(rule("toc-page")).toContain("margin-inline-start: 0.4em");
});

it.each([
  { target: " ", expected: "" },
  { target: "索引", expected: "索引" },
  { target: "第 3", expected: "第 3" },
])(
  "projects an OCR contents title and target $target without guessing numeric suffixes",
  async ({ target, expected }) => {
    const block = {
      ...base,
      ocr: true,
      label: "content",
      text: "Native",
      toc: { title: "Index", page: "3" },
    };
    const translation = {
      ...complete,
      blockId: block.id,
      ocrText: "Index......3",
      target,
    };
    await act(async () =>
      root.render(
        <TranslationText
          documentId="d"
          block={block}
          retry={() => {}}
          policy={{ ...defaultPolicy, reflow: true }}
          translation={translation}
        />,
      ),
    );
    expect(host.querySelector("[data-reflow-source]")?.textContent).toBe(
      "Index",
    );
    expect(
      host.querySelector("[data-translation-block]")?.textContent ?? "",
    ).toBe(expected);
    expect(host.querySelectorAll(".toc-page")).toHaveLength(expected ? 2 : 1);
    expect(reflowBlockText(block, translation)).toBe(
      "Index 3" + (expected ? "\n\n" + expected + " 3" : ""),
    );
  },
);

it("copies an unmounted OCR contents row and saves only the translated title", () => {
  const block = {
    ...base,
    ocr: true,
    label: "content",
    text: "Native",
    toc: { title: "Index", page: "465" },
  };
  const translation = {
    ...complete,
    blockId: block.id,
    ocrText: "Index......465",
    target: "索引",
  };
  const rows = [{ ...base, id: "first" }, block, { ...base, id: "last" }];
  const translations = new Map([[block.id, translation]]);
  const container = document.createElement("div");
  container.innerHTML =
    '<div data-reader-row="first">start</div><div data-reader-row="last">end</div>';
  const range = document.createRange();
  range.selectNodeContents(container);
  Object.assign(range, { getBoundingClientRect: () => new DOMRect() });
  const logical = logicalSelection(container, range, rows, translations);
  expect(logical.text).toBe("start\n\nIndex 465\n\n索引 465\n\nend");
  const selection = readingSelection(container, range, logical, translations)!;
  const part = selection.parts!.find((p) => p.location.translation)!.location
    .translation!.ranges[0];
  expect(part).toMatchObject({
    targetText: "索引",
    quote: "索引",
    wholeBlock: true,
  });
  expect(part.start).toBeUndefined();
  expect(part.end).toBeUndefined();
});
