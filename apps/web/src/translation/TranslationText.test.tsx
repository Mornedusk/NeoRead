// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  Annotation,
  PDFBlock,
  TranslationBlock,
  ReaderAdapter,
} from "@neoread/core";
import { MessageMarkdown } from "../chat/MessageMarkdown";
import { figureTarget } from "../readers/figure-references";
import { logicalSelection } from "./logical-selection";
import { reflowBlockText } from "./reflow";
import { readFileSync } from "node:fs";
import { reflowSourceSelection } from "./reflow-selection";
import { pdfSourceMarkRanges } from "./pdf-source-marks";
import { translatedSelection } from "./selection";
import { translatedAnnotationRanges } from "./annotations";
import { SentenceIndex } from "./sentence-index";
import { PDFTranslationRow } from "./PDFTranslationRow";
import { defaultPolicy } from "./blocks/presentation";
import { ReflowSource, TranslationText } from "./TranslationText";
import example from "../../../server/internal/neoread/example-paper/paper.json";
import "../chat/MathFormula";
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
      <ReflowSource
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
  const sentence = host.querySelector('[data-source-sentence="1"]')!;
  expect(sentence.querySelector(".katex")?.textContent).toContain("∑");
  expect(host.textContent).toContain("variance 1. Then their dot product");
  expect(sentence.getAttribute("data-anchor")).toBe(
    "Then their dot product, q · k = P d k q k , has mean 0 and variance d . i =1 i i k",
  );
  expect(sentence.querySelector(".katex-error")).toBeNull();
});

it("renders every bundled mathematical source sentence without broken LaTeX", async () => {
  const translations = example.translations.filter((item) =>
    item.sentences?.some((sentence) => sentence.target.includes("$")),
  ) as TranslationBlock[];
  await act(async () =>
    root.render(
      <>
        {translations.map((translation) => (
          <ReflowSource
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
  for (const translation of translations) {
    for (const [index, sentence] of translation.sentences.entries()) {
      if (!sentence.target.includes("$")) continue;
      const source = host.querySelector(
        `[data-reflow-source="${translation.blockId}"] [data-source-sentence="${index}"]`,
      )!;
      expect(
        source.querySelector(".katex"),
        `${translation.blockId}:${index}`,
      ).not.toBeNull();
      expect(
        source.querySelector(".katex-error"),
        `${translation.blockId}:${index}`,
      ).toBeNull();
    }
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
      sentences: [{ source: caption, target: "表 5. 结果。" }],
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
      sentences: [],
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
        sentences: [],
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
            sentences: [],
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
      sentences: [],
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
      sentences: [],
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
      sentences: [],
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
          sentences: [],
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
      sentences:
        label === "text" ? [{ source: "Original", target: "旧译文" }] : [],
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
      expect(
        host.querySelector(".translation-sentences")?.textContent,
      ).toContain("旧译文");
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

const paragraph: PDFBlock = { ...base, label: "text", image: undefined };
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
            sentences: [],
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
  sentences: [{ source: "A sentence.", target: "一句话。" }],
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
        <ReflowSource block={{ ...paragraph, text }} onCitation={vi.fn()} />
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

it("preserves source and translated UTF-16 selections at repeated words", async () => {
  const text = "📚 repeated b ˜ ⊥ and f RMF probe, 13 repeated.";
  const block = { ...paragraph, text };
  const translation = {
    ...complete,
    sentences: [{ source: text, target: text }],
  };
  const mark: Annotation = {
    id: "x",
    documentId: "doc",
    kind: "highlight",
    note: "",
    color: "yellow",
    quote: "repeated",
    createdAt: "",
    location: { type: "pdf", page: 1 },
  };
  for (const t of [undefined, translation]) {
    await act(async () =>
      root.render(
        <TranslationText
          block={block}
          translation={t}
          documentId="doc"
          retry={vi.fn()}
          policy={{ ...defaultPolicy, reflow: true }}
          onCitation={vi.fn()}
        />,
      ),
    );
    const source = host.querySelector<HTMLElement>("[data-reflow-source]")!;
    const range = document.createRange();
    const select = (node: Element) => {
      const child = document
        .createTreeWalker(node, NodeFilter.SHOW_TEXT)
        .nextNode()!;
      range.setStart(child, text.lastIndexOf("repeated"));
      range.setEnd(child, text.length - 1);
    };
    select(source);
    Object.assign(range, { getBoundingClientRect: () => new DOMRect() });
    const selection = reflowSourceSelection(host, range, [block])!;
    expect(selection.text).toBe("repeated");
    expect(selection.location.quote).toBe("repeated");
    const replay = (location: Annotation["location"]) =>
      pdfSourceMarkRanges(
        host,
        { ...mark, location },
        [block],
        {} as ReaderAdapter,
      );
    expect(replay(selection.location).map(String)).toEqual([selection.text]);
    expect(replay(selection.location)[0].startOffset).toBe(
      text.lastIndexOf("repeated"),
    );
    if (!t) continue;
    const target = host.querySelector("[data-translation-block]")!;
    select(target);
    const fresh = translatedSelection(host, range, [block], [t])!.selection;
    const saved = fresh.location.translation!;
    const part = saved.ranges![0];
    const translated = (p: typeof part) =>
      translatedAnnotationRanges(
        host,
        [
          {
            ...mark,
            location: {
              ...mark.location,
              translation: { ...saved, ranges: [p] },
            },
          },
        ],
        [t],
      )[0]?.range;
    expect(translated(part).toString()).toBe(selection.text);
    const prefix = "Status ";
    const shifted = {
      ...part,
      renderedText: prefix + text,
      start: part.start + prefix.length,
      end: part.end + prefix.length,
    };
    expect(translated(shifted).toString()).toBe(selection.text);
    expect(translated({ ...shifted, targetText: "changed" })).toBeUndefined();
  }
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
  expect(button.closest(".translation-sentences")).toBeNull();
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
          translation={{ ...complete, status: "pending", sentences: [] }}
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
      sentences: [{ source: "Table 2. Results.", target: "表 2. 结果。" }],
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
      sentences: [{ source: "Table 2. Results.", target: "表 2. 结果。" }],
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
      sentences: [],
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
    sentences: [],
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
            sentences: [
              { source: "Table 2. Results.", target: "表 2. 结果。" },
            ],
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
            sentences: [],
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
          sentences: [],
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
              sentences: [{ source: "See [1].", target: "参见 [1]。" }],
            }}
          />
        </>,
      ),
    );
    expect(host.querySelectorAll(".translation-references li")).toHaveLength(2);
    expect(host.querySelector(".translation-references a")).toBeNull();
    expect(host.querySelectorAll("[data-translation-block]")).toHaveLength(1);
    const link = host.querySelector<HTMLAnchorElement>(
      ".translation-sentence a",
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
  ["content", ".translation-sentences"],
  ["unknown_label", ".translation-sentences"],
  ["figure_title", ".translation-caption"],
  ["footnote", ".translation-footnote"],
  ["vision_footnote", ".translation-footnote"],
  ["aside_text", ".translation-footnote"],
])("renders %s with shared sentence anchors", async (label, selector) => {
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
  expect(host.querySelector("[data-source-sentence]")?.textContent).toBe(
    "A sentence.",
  );
  expect(
    host.querySelector("[data-translation-block] [data-sentence]")?.textContent,
  ).toBe("一句话。");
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
            sentences: [{ source: caption, target: text }],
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

it("replays UTF-16 caption selections in both directions across reflow, recognition and original images", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const block = { ...base, caption: "Table 1. Results." };
  const translation: TranslationBlock = {
    ...complete,
    sentences: [
      { source: "Table 1.", target: "表 1. 📊Results" },
      { source: "Results.", target: "Results" },
    ],
    table: { source: "image", status: "complete", markdown: tableMarkdown },
  };
  const layouts = [
    { reflow: false, tableOriginal: false },
    { reflow: true, tableOriginal: false },
    { reflow: true, tableOriginal: true },
    { reflow: false, tableOriginal: true },
    { reflow: false, tableOriginal: false, pending: true },
  ];
  const events = {
    register: vi.fn(),
    retry: vi.fn(),
    convertAsset: vi.fn(),
    citation: vi.fn(),
    figureHover: vi.fn(),
    figureSelect: vi.fn(),
    click: vi.fn(),
    keyDown: vi.fn(),
    pointer: vi.fn(),
    leave: vi.fn(),
  };
  const annotations: Annotation[] = [];
  for (const { reflow, tableOriginal, pending } of [
    ...layouts,
    ...[...layouts].reverse(),
  ]) {
    const current: TranslationBlock = pending
      ? { ...translation, table: { source: "image", status: "running" } }
      : translation;
    await act(async () =>
      root.render(
        <PDFTranslationRow
          block={block}
          translation={current}
          policy={{ ...defaultPolicy, reflow, tableOriginal }}
          focused={false}
          searchHit
          annotated
          imageTheme="light"
          renderImage={undefined}
          documentId="doc"
          events={events}
        />,
      ),
    );
    const section = host.querySelector(
      "section[data-reader-row][data-search-hit]",
    )!;
    expect(section.hasAttribute("data-reflow-block")).toBe(reflow);
    expect(section.querySelector(":scope > .translation-body")).toBeTruthy();
    expect(section.hasAttribute("data-translation-block")).toBe(false);
    expect(host.querySelectorAll("[data-translation-block]")).toHaveLength(1);
    expect(!!host.querySelector(".translation-table")).toBe(
      !tableOriginal && !pending,
    );
    expect(!!host.querySelector(".translation-table-status")).toBe(!!pending);
    const sentence = section.querySelector('[data-sentence="1"]')!;
    const range = document.createRange();
    range.selectNodeContents(sentence);
    Object.assign(range, { getBoundingClientRect: () => new DOMRect() });
    const { selection } = translatedSelection(host, range, [block], [current])!;
    expect(selection.location.translation?.ranges).toEqual([
      expect.objectContaining({
        start: "表 1. 📊Results".length,
        end: "表 1. 📊ResultsResults".length,
        renderedText: "表 1. 📊ResultsResults",
        quote: "Results",
        sentenceIndexes: [1],
      }),
    ]);
    annotations.push({
      id: String(annotations.length),
      documentId: "doc",
      kind: "highlight",
      quote: selection.text,
      location: selection.location,
      note: "",
      color: "yellow",
      createdAt: "",
    });
    const replay = translatedAnnotationRanges(host, annotations, [current]);
    expect(replay).toHaveLength(annotations.length);
    for (const { range } of replay)
      expect(sentence.contains(range.startContainer)).toBe(true);
    range.selectNodeContents(section);
    expect(
      translatedSelection(host, range, [block], [current])?.selection.text,
    ).toBe("表 1. 📊ResultsResults");
  }
});

it("never paints raw inline TeX during cold mount and preserves the source anchor", async () => {
  const source = "😀 $R^{n}$";
  await act(async () =>
    root.render(<ReflowSource block={{ ...base, text: source }} />),
  );
  const sentence = host.querySelector(".reflow-sentence")!;
  expect(sentence.getAttribute("data-anchor")).toBe(source);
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
  sentences: [],
};

it.each(["FIG. 9.", "**FIG. 9.**"])(
  "renders %s as one OCR caption with native formula and sentence anchors",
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
      sentences: [
        { source: "FIG. 9. " + body, target: "**图 9.** 分布。" },
        { source: "Next result.", target: "下一项。" },
      ],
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
    const source = host.querySelector('[data-source-sentence="0"]')!;
    expect(source.getAttribute("data-anchor")).toBe(first);
    expect(source.querySelector("strong")?.textContent).toBe("FIG. 9.");
    expect(host.querySelector("[data-sentence] strong")?.textContent).toBe(
      "图 9.",
    );
    expect(source.querySelectorAll(".katex")).toHaveLength(2);
    const atoms = source.querySelectorAll("[data-tex]");
    expect(Array.from(atoms, (a) => a.getAttribute("data-tex"))).toEqual([
      "n_{e}",
      "P_{rf} = 1",
    ]);
    for (const [i, native] of ["n e", "P rf = 1"].entries()) {
      const range = document.createRange();
      range.selectNode(atoms[i]);
      Object.assign(range, { getBoundingClientRect: () => new DOMRect() });
      const start = first.indexOf(native);
      expect(
        reflowSourceSelection(host, range, [block])?.location
          .sourceAnchors?.[0],
      ).toMatchObject({
        source: native,
        start,
        end: start + native.length,
      });
    }
    const index = new SentenceIndex(
      host,
      {} as ReaderAdapter,
      new Map([[block.id, host]]),
    );
    try {
      index.blocks.set(block.id, block);
      index.translations.set(block.id, row);
      expect(index.sourceRanges(row, 1).map(String).join("")).toBe(
        "Next result.",
      );
      expect(index.linkedTargets(row, 1).map(String).join("")).toBe("下一项。");
    } finally {
      index.destroy();
    }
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
  expect(host.querySelector("[data-anchor]")?.getAttribute("data-anchor")).toBe(
    recognized.ocrText,
  );
  expect(host.querySelector(".katex")).toBeTruthy();
});

it("maps a cross-formula selection to native UTF-16 and restores the second occurrence", async () => {
  const row = {
    ...pendingMath,
    ocrText: String.raw`😀 Let \(\mathbb{R}^3\) be \(\mathbb{R}^3\).`,
  };
  await render(nativeMath, row);
  const atoms = host.querySelectorAll("[data-tex]");
  const range = document.createRange();
  range.setStart(atoms[1].previousSibling!, 1);
  range.setEndAfter(atoms[1]);
  Object.assign(range, { getBoundingClientRect: () => new DOMRect() });
  const selection = reflowSourceSelection(host, range, [nativeMath])!;
  expect(selection.location.sourceAnchors?.[0]).toMatchObject({
    text: nativeMath.text,
    source: "be R3",
    start: 10,
    end: 15,
  });
  const mark = {
    kind: "highlight",
    location: selection.location,
  } as Annotation;
  const restore = () =>
    pdfSourceMarkRanges(host, mark, [nativeMath], {} as ReaderAdapter);
  expect(
    restore().at(-1)?.cloneContents().querySelector("[data-tex]"),
  ).toBeTruthy();
  await render(nativeMath, pendingMath);
  expect(restore().map(String).join("")).toBe("be R3");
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
      <ReflowSource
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

it("keeps an ambiguous formula selection at paragraph scope", async () => {
  const block = { ...nativeMath, text: "A x plus y plus z." };
  const row = { ...pendingMath, ocrText: String.raw`A \(x\) plus \(y+z\).` };
  await render(block, row);
  const range = document.createRange();
  range.selectNode(host.querySelector("[data-tex]")!);
  Object.assign(range, { getBoundingClientRect: () => new DOMRect() });
  const anchor = reflowSourceSelection(host, range, [block])!.location
    .sourceAnchors![0];
  expect(anchor.source).toBe(block.text);
  expect(anchor.start).toBeUndefined();
  expect(anchor.end).toBeUndefined();
});

it("links an untranslated OCR row to the same native passage in the visible PDF", async () => {
  const row = {
    ...pendingMath,
    ocrText: String.raw`😀 Let \(R^3\) be \(R^3\).`,
  };
  await render(nativeMath, row);
  const pane = document.createElement("div");
  pane.className = "translation-source";
  host.append(pane);
  const pdf = document.createRange();
  const sentenceRanges = vi.fn(() => [pdf]);
  const index = new SentenceIndex(
    host,
    { sentenceRanges } as unknown as ReaderAdapter,
    new Map([[nativeMath.id, host]]),
  );
  try {
    index.blocks.set(nativeMath.id, nativeMath);
    const source = index.hoverSource(nativeMath.id)!;
    const both = index.sourceRanges(source, 0);
    expect(both).toContain(pdf);
    expect(both.length).toBeGreaterThan(1);
    expect(sentenceRanges).toHaveBeenCalledWith([
      { blockId: nativeMath.id, sources: [nativeMath.text], sourceOffset: 0 },
    ]);
    pane.setAttribute("inert", "");
    expect(index.sourceRanges(source, 0)).not.toContain(pdf);
  } finally {
    index.destroy();
    pane.remove();
  }
});

it("keeps a local mark and selection precise across punctuation edits and a formula", async () => {
  const text = "Before R³ choose only this word.";
  const block = { ...nativeMath, text };
  const row = {
    ...pendingMath,
    ocrText: String.raw`Before \(R^3\), choose only this word!`,
  };
  await render(block, row);
  const start = text.indexOf("only");
  const anchor = {
    blockId: block.id,
    page: block.page,
    bounds: block.bounds,
    text,
    source: "only",
    start,
    end: start + 4,
  };
  const mark = {
    kind: "highlight",
    location: { type: "pdf", page: 1, sourceAnchors: [anchor] },
  } as Annotation;
  const ranges = pdfSourceMarkRanges(host, mark, [block], {} as ReaderAdapter);
  expect(ranges.map(String)).toEqual(["only"]);
  Object.assign(ranges[0], { getBoundingClientRect: () => new DOMRect() });
  expect(
    reflowSourceSelection(host, ranges[0], [block])!.location.sourceAnchors,
  ).toEqual([anchor]);
});

it.each([false, true])(
  "links both directions across OCR sentence boundaries (ambiguous=%s)",
  async (ambiguous) => {
    const block = {
      ...nativeMath,
      text: ambiguous ? "Unrelated native content." : "First R³ next term.",
    };
    const first = String.raw`First \(R^3\).`;
    const row = {
      ...complete,
      blockId: block.id,
      ocrText: first + " Next term!",
      sentences: [
        { source: first, target: "One." },
        { source: "Next term!", target: "Two." },
      ],
    };
    await act(async () =>
      root.render(
        <TranslationText
          block={block}
          translation={row}
          documentId="doc"
          policy={{ ...defaultPolicy, reflow: true }}
          retry={() => {}}
        />,
      ),
    );
    const pane = document.createElement("div");
    pane.className = "translation-source";
    host.append(pane);
    const pdf = document.createRange();
    const sentenceRanges = vi.fn(([passage]: { sourceOffset?: number }[]) =>
      passage.sourceOffset === 0 ? [] : [pdf],
    );
    const index = new SentenceIndex(
      host,
      { sentenceRanges } as unknown as ReaderAdapter,
      new Map([[block.id, host]]),
    );
    try {
      index.blocks.set(block.id, block);
      index.translations.set(block.id, row);
      const source = index.hoverSource(block.id)!;
      const fromTranslation = index.sourceRanges(row, 1);
      expect(fromTranslation).toContain(pdf);
      expect(fromTranslation.map(String).join("")).toContain("Next term!");
      expect(sentenceRanges).toHaveBeenCalledWith([
        {
          blockId: block.id,
          sources: [ambiguous ? block.text : "next term."],
          ...(ambiguous ? {} : { sourceOffset: "firstr³".length }),
        },
      ]);
      const hit = source.sentences.findIndex((_, i) =>
        index.sourceRanges(source, i).includes(pdf),
      );
      expect(index.linkedTargets(source, hit).map(String).join("")).toBe(
        ambiguous ? "One.Two." : "Two.",
      );
    } finally {
      index.destroy();
      pane.remove();
    }
  },
);

it("anchors an isolated OCR semicolon to just the native period", async () => {
  const block = { ...nativeMath, text: "Alpha. Beta." };
  const row = { ...pendingMath, ocrText: "Alpha; Beta." };
  await render(block, row);
  const root = host.querySelector("[data-source-sentence]")!;
  const text = document
    .createTreeWalker(root, NodeFilter.SHOW_TEXT)
    .nextNode()!;
  const range = document.createRange();
  range.setStart(text, 5);
  range.setEnd(text, 6);
  Object.assign(range, { getBoundingClientRect: () => new DOMRect() });
  const selection = reflowSourceSelection(host, range, [block])!;
  expect(selection.location.sourceAnchors).toEqual([
    expect.objectContaining({
      source: ".",
      start: 5,
      end: 6,
      text: block.text,
    }),
  ]);
  const mark = {
    kind: "highlight",
    location: selection.location,
  } as Annotation;
  expect(
    pdfSourceMarkRanges(host, mark, [block], {} as ReaderAdapter).map(String),
  ).toEqual([";"]);
});

it.each([
  [true, false],
  [true, true],
  [false, true],
])(
  "renders TOC pages once per visible side (reflow %s, translate %s)",
  async (reflow, translate) => {
    const title = "𝑥 repeated repeated",
      page = "465";
    const block = {
      ...base,
      image: undefined,
      label: "content",
      text: "  " + title + ".".repeat(124) + page,
      toc: { title, page },
    };
    const translation = {
      ...complete,
      blockId: block.id,
      sentences: [{ source: title, target: "重复……465" }],
    };
    const render = (b: PDFBlock) =>
      act(async () =>
        root.render(
          <TranslationText
            documentId="d"
            retry={() => {}}
            block={b}
            policy={{ ...defaultPolicy, reflow, translate }}
            translation={b.toc ? translation : undefined}
          />,
        ),
      );
    await render(block);
    const rows = host.querySelectorAll(".toc-row");
    expect(rows).toHaveLength(Number(reflow) + Number(translate));
    for (const row of rows) {
      expect(row.querySelector('.toc-leader[aria-hidden="true"]')).toBeTruthy();
      expect(row.textContent?.match(/465/g)).toHaveLength(1);
      expect(row.textContent).not.toContain("...");
    }
    if (reflow) {
      const node = host.querySelector("[data-source-sentence]")!;
      expect(node.getAttribute("data-anchor")).toBe(title);
      const range = document.createRange();
      range.setStart(node.firstChild!, title.lastIndexOf("repeated"));
      range.setEnd(node.firstChild!, title.length);
      Object.assign(range, { getBoundingClientRect: () => new DOMRect() });
      const selection = reflowSourceSelection(host, range, [block])!;
      expect(selection.text).toBe("repeated");
      expect(selection.location.sourceAnchors?.[0]).toMatchObject({
        text: block.text,
        start: block.text.lastIndexOf("repeated"),
        end: 2 + title.length,
      });
      const ranges = pdfSourceMarkRanges(
        host,
        { kind: "highlight", location: selection.location } as Annotation,
        [block],
        {} as ReaderAdapter,
      );
      expect(ranges[0].startOffset).toBe(title.lastIndexOf("repeated"));
      await render({ ...block, toc: undefined, text: "Ordinary ... prose" });
      expect(host.querySelector(".toc-row")).toBeNull();
      expect(host.textContent).toContain("Ordinary ... prose");
    }
  },
);

it("reserves only one inline gap when a TOC leader collapses", () => {
  const css = readFileSync(`${import.meta.dirname}/translation.css`, "utf8");
  const rule = (name: string) => css.split("." + name + " {")[1].split("}")[0];
  expect(rule("toc-row")).toContain("display: flex");
  expect(rule("toc-row")).not.toContain("gap:");
  expect(rule("toc-leader")).toContain("min-width: 0");
  expect(rule("toc-page")).toContain("margin-inline-start: 0.4em");
});

it.each([
  { targets: [" "], expected: "" },
  { targets: ["索引……3"], expected: "索引" },
  { targets: ["索引", "3"], expected: "索引" },
  { targets: ["第 3"], expected: "第 3" },
])(
  "projects an OCR contents title and target $targets without guessing numeric suffixes",
  async ({ targets, expected }) => {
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
      sentences: targets.map((target) => ({ source: "Index......3", target })),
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
    sentences: [{ source: "Index", target: "索引……465" }],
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
  const selection = translatedSelection(
    container,
    range,
    rows,
    translations,
    logical,
  )!.selection;
  expect(selection.location.translation?.ranges?.[0]).toMatchObject({
    targetText: "索引",
    quote: "索引",
    sourceText: "Index",
    start: 0,
    end: 2,
  });
});

it("clips old whole-line and partial TOC marks to the visible title", async () => {
  const block = {
    ...base,
    image: undefined,
    label: "content",
    text: "  Index......465",
    toc: { title: "Index", page: "465" },
  };
  await act(async () =>
    root.render(
      <TranslationText
        documentId="d"
        block={block}
        retry={() => {}}
        policy={{ ...defaultPolicy, reflow: true, translate: false }}
      />,
    ),
  );
  for (const start of [0, 4]) {
    const anchor = {
      blockId: block.id,
      page: block.page,
      bounds: block.bounds,
      text: block.text,
      start,
      end: block.text.length,
      source: block.text.slice(start).trim(),
    };
    const annotation = {
      kind: "highlight",
      location: { type: "pdf", page: block.page, sourceAnchors: [anchor] },
    } as Annotation;
    expect(
      pdfSourceMarkRanges(host, annotation, [block], {} as ReaderAdapter).map(
        String,
      ),
    ).toEqual([start ? "dex" : "Index"]);
  }
});
