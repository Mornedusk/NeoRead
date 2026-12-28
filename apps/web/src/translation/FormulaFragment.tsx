import { FormulaRow } from "./FormulaRow";
import MathFormula from "../chat/MathFormula";
import type { ReactNode } from "react";
export default function FormulaFragment({
  content,
  fallback,
  number,
  ratio,
}: {
  content: string;
  fallback: ReactNode;
  number?: string;
  ratio: number;
}) {
  const match = /^\s*\$\$([\s\S]+?)\$\$\s*$/.exec(content);
  return (
    <FormulaRow number={number}>
      {match?.[1].trim() ? (
        <MathFormula
          value={match[1].trim()}
          display
          fallback={fallback}
          pending={
            <span
              style={{ display: "block", width: "100%", aspectRatio: ratio }}
            />
          }
        />
      ) : (
        fallback
      )}
    </FormulaRow>
  );
}
