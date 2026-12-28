import FormulaFragment from "../FormulaFragment";
import { FormulaRow } from "../FormulaRow";
import { splitFormulaTag } from "../formulaNumbers";
import { ReadingMarkdown } from "./Sentences";
import type { RendererProps } from "./registry";

export function Formula({ block, view, image, formulaNumber }: RendererProps) {
  const tagged = view.latex ? splitFormulaTag(view.latex) : undefined;
  // A merged tag is already visible in the original crop.
  const number =
    view.original && !formulaNumber
      ? undefined
      : (tagged?.number ?? formulaNumber);
  const fallback = image || <ReadingMarkdown content={block.text} />;
  const row = <FormulaRow number={number}>{fallback}</FormulaRow>;
  return (
    <>
      {tagged && !view.original ? (
        <FormulaFragment
          content={tagged.markdown}
          ratio={
            block.bounds?.height ? block.bounds.width / block.bounds.height : 1
          }
          fallback={fallback}
          number={number}
        />
      ) : (
        row
      )}
      {view.recognition?.notice && (
        <div className="translation-formula-status" role="status">
          <span>{view.recognition.notice}</span>
        </div>
      )}
    </>
  );
}
