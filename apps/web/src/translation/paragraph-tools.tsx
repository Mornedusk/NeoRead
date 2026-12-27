import type { PDFBlock, ReaderTheme, TranslationBlock } from "@neoread/core";
import { Languages, RotateCcw, Sigma, Table2 } from "lucide-react";
import type { BlockTool } from "../BlockActions";

/** Blocks shown as their original instead of a translation. */
export const preservedLabels = [
  "reference",
  "reference_content",
  "display_formula",
  "inline_formula",
  "formula_number",
  "header",
  "footer",
  "number",
];

/** Whether translation panes show a formula's or table's image, not its conversion. */
export function originalAssets(
  theme: Pick<ReaderTheme, "formulaOriginal" | "tableOriginal">,
) {
  return {
    formulaOriginal: theme.formulaOriginal === true,
    tableOriginal: theme.tableOriginal !== false,
  };
}

type ToolBlock = Pick<PDFBlock, "label" | "text" | "image" | "caption">;

/** The actions a paragraph offers for its current translation state. */
export function paragraphTools(
  block: ToolBlock,
  translation: TranslationBlock | undefined,
  {
    retry,
    convertTable = retry,
    paused = false,
    showTranslation = true,
    formulaOriginal = false,
    tableOriginal = false,
  }: {
    retry: () => void;
    convertTable?: () => void;
    paused?: boolean;
    showTranslation?: boolean;
    formulaOriginal?: boolean;
    tableOriginal?: boolean;
  },
): BlockTool[] {
  const tools: BlockTool[] = [];
  const status = translation?.status;
  const halted = paused && status === "pending";
  if (["display_formula", "inline_formula"].includes(block.label)) {
    if (
      showTranslation &&
      block.image &&
      !formulaOriginal &&
      (status === "failed" || status === "idle")
    )
      tools.push({
        action: "convert",
        run: convertTable,
        label: status === "failed" ? "重试公式" : "识别公式",
        icon: <Sigma />,
      });
    const text = translation?.formulaMarkdown?.trim()
      ? translation.formulaMarkdown
      : block.text;
    if (text.trim())
      tools.push({ action: "copyLatex", label: "复制 LaTeX", text });
    return tools;
  }
  const markdown = translation?.table?.markdown;
  if (block.label === "table" && markdown?.trim())
    tools.push({
      action: "copyMarkdown",
      label: "复制 Markdown",
      text: markdown,
    });
  if (!showTranslation) return tools;
  // A captioned table's record status belongs to its caption; the
  // conversion keeps its own.
  const conversion =
    block.label === "table" && block.image ? translation?.table : undefined;
  if (conversion && !conversion.markdown && !tableOriginal) {
    const converting = block.caption?.trim() ? conversion.status : status;
    if (converting === "failed")
      tools.push({
        action: "convert",
        run: convertTable,
        label: "重试表格",
        icon: <Table2 />,
      });
    else if (converting !== "pending" && converting !== "running")
      tools.push({
        action: "convert",
        run: convertTable,
        label: "识别表格",
        icon: <Table2 />,
      });
  }
  const asset =
    !!block.image ||
    ["algorithm", "table", "chart", "image"].includes(block.label);
  if (preservedLabels.includes(block.label) || (asset && !block.caption))
    return tools;
  if (status === "complete" || status === "failed")
    tools.push({
      action: "translate",
      run: retry,
      label: "重新翻译此段",
      icon: <RotateCcw />,
    });
  else if (status === "idle" || halted)
    tools.push({
      action: "translate",
      run: retry,
      label: "翻译此段",
      icon: <Languages />,
    });
  return tools;
}
