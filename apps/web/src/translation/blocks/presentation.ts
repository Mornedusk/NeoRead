import { blockAsset, recognizedText } from "../../block-content";
import type { PDFBlock, TranslationBlock } from "@neoread/core";

export type DisplayBlock = Pick<PDFBlock, "id" | "label" | "text"> &
  Partial<PDFBlock>;

export interface BlockPolicy {
  reflow: boolean;
  translate: boolean;
  recognize: boolean;
  paused: boolean;
  formulaOriginal: boolean;
  tableOriginal: boolean;
}

export const defaultPolicy: BlockPolicy = {
  reflow: false,
  translate: true,
  recognize: true,
  paused: false,
  formulaOriginal: false,
  tableOriginal: false,
};

const labels = {
  reference: "reference",
  reference_content: "reference",
  doc_title: "title",
  paragraph_title: "title",
  abstract: "abstract",
  text: "paragraph",
  content: "paragraph",
  display_formula: "formula",
  inline_formula: "formula",
  image: "figure",
  chart: "figure",
  table: "table",
  figure_title: "caption",
  algorithm: "algorithm",
  footnote: "footnote",
  vision_footnote: "footnote",
  aside_text: "footnote",
  formula_number: "original",
  header: "original",
  footer: "original",
  number: "original",
} as const;
export type BlockKind = (typeof labels)[keyof typeof labels];
const kinds = new Map<string, BlockKind>(Object.entries(labels));

export function isEmptyReference(block: DisplayBlock) {
  return (
    kinds.get(block.label) === "reference" && !block.image && !block.text.trim()
  );
}

function translationState(
  translation: TranslationBlock | undefined,
  paused: boolean,
) {
  const status = translation?.status;
  const halted = paused && status === "pending";
  const failed = status === "failed";
  return {
    sentences:
      status === "complete" || failed ? translation?.sentences : undefined,
    notice: failed
      ? translation?.error || "此段翻译失败"
      : status === "complete"
        ? undefined
        : status === "idle"
          ? "未翻译"
          : halted
            ? "翻译已暂停"
            : "翻译中…",
    action:
      status === "complete" || failed
        ? ("retry" as const)
        : status === "idle" || halted
          ? ("translate" as const)
          : undefined,
  };
}

// A captioned table's main record describes its caption. Its conversion is
// independently retryable, even when the caption has already finished.
function recognition(
  kind: BlockKind,
  captioned: boolean,
  translation?: TranslationBlock,
) {
  const formula = kind === "formula";
  const record = formula || !captioned ? translation : translation?.table;
  const status = record?.status;
  const name = formula ? "公式" : "表格";
  const failed = status === "failed";
  const active =
    status === "pending" || status === "running" || (formula && !translation);
  return {
    notice: failed
      ? record?.error || name + "识别失败"
      : active
        ? name + "识别中…"
        : undefined,
    action: failed
      ? "重试" + name
      : status === "idle" || (!formula && !status)
        ? "识别" + name
        : undefined,
  };
}

/** Shared by the row, the popup and both hover toolbars. */
export function resolveBlockPresentation(
  block: DisplayBlock,
  translation: TranslationBlock | undefined,
  policy: BlockPolicy,
) {
  const label = kinds.get(block.label) ?? "paragraph";
  // Match the server's asset rule. A crop attached to scanned prose serves
  // OCR only. A non-OCR image uses its caption as the translation source.
  const formula = label === "formula",
    table = label === "table";
  const preserved = formula || label === "reference" || label === "original";
  const crop = !!blockAsset(block) && !preserved;
  const kind = crop && !table && label !== "algorithm" ? "figure" : label;
  const asset = table || kind === "figure" || kind === "algorithm";
  const caption = block.caption?.trim();
  const ocr = !asset && !preserved && block.ocr;
  const text = asset
    ? caption
    : ocr && !block.text.trim()
      ? recognizedText(translation)
      : (block.toc?.title ?? block.text);
  const prose = !preserved && text?.trim() ? text : undefined;
  const placeholder = ocr && !prose;
  const target =
    policy.translate && prose
      ? translationState(translation, policy.paused)
      : undefined;
  if (block.toc && target?.sentences?.length) {
    const last = target.sentences.at(-1)!;
    const title = tocTarget(last.target, block.toc);
    if (title !== last.target)
      target.sentences = [
        ...target.sentences.slice(0, -1),
        { ...last, target: title },
      ];
  }
  const original =
    !!block.image &&
    ((formula && policy.formulaOriginal) || (table && policy.tableOriginal));
  const latex =
    formula && translation?.formulaMarkdown?.trim()
      ? translation.formulaMarkdown
      : undefined;
  const markdown =
    table && translation?.table?.markdown?.trim()
      ? translation.table.markdown
      : undefined;
  const copyLatex = formula ? (latex ?? block.text) : undefined;
  const recognize =
    policy.recognize &&
    block.image &&
    !original &&
    (formula || (table && translation?.table));
  return {
    kind,
    original,
    caption,
    placeholder,
    image: asset || preserved || placeholder ? block.image : undefined,
    source:
      policy.reflow || (ocr && !target?.sentences?.length) ? prose : undefined,
    target,
    recognition: recognize
      ? recognition(kind, !!caption, translation)
      : undefined,
    latex:
      translation?.status === "complete" || translation?.status === "failed"
        ? latex
        : undefined,
    tableMarkdown: !original && block.image ? markdown : undefined,
    copyLatex: copyLatex?.trim() ? copyLatex : undefined,
    copyMarkdown: markdown,
  };
}

export type BlockPresentation = ReturnType<typeof resolveBlockPresentation>;

export function tocTarget(
  text: string,
  { page, title }: NonNullable<PDFBlock["toc"]>,
) {
  const trimmed = text.trimEnd();
  const prefix = trimmed.slice(0, -page.length);
  return trimmed.endsWith(page) &&
    /\s$/u.test(prefix) &&
    !title.endsWith(" " + page)
    ? prefix.trimEnd()
    : text;
}
