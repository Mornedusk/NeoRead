import { lazy, Suspense } from "react";
import { FormulaRow } from "../FormulaRow";
import { splitFormulaTag } from "../formulaNumbers";
import { ReadingMarkdown } from "./Sentences";
import type { RendererProps } from "./registry";

const FormulaFragment = lazy(() => import("../FormulaFragment"));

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
        <Suspense fallback={row}>
          <FormulaFragment
            content={tagged.markdown}
            fallback={fallback}
            number={number}
          />
        </Suspense>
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
