import { Languages, RotateCcw, Sigma, Table2 } from "lucide-react";
import type { BlockTool } from "../BlockActions";
import type { BlockPresentation } from "./blocks/presentation";

export function paragraphTools(
  view: BlockPresentation,
  {
    retry,
    convertAsset = retry,
  }: { retry: () => void; convertAsset?: () => void },
): BlockTool[] {
  const tools: BlockTool[] = [];
  if (view.recognition?.action)
    tools.push({
      action: "convert",
      run: convertAsset,
      label: view.recognition.action,
      icon: view.kind === "formula" ? <Sigma /> : <Table2 />,
    });
  if (view.copyLatex)
    tools.push({
      action: "copyLatex",
      label: "复制 LaTeX",
      text: view.copyLatex,
    });
  if (view.copyMarkdown)
    tools.push({
      action: "copyMarkdown",
      label: "复制 Markdown",
      text: view.copyMarkdown,
    });
  if (view.target?.action) {
    const again = view.target.action === "retry";
    tools.push({
      action: "translate",
      run: retry,
      label: again ? "重新翻译此段" : "翻译此段",
      icon: again ? <RotateCcw /> : <Languages />,
    });
  }
  return tools;
}
