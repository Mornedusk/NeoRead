import { FormulaRow } from "./FormulaRow";
import MathFormula from "../chat/MathFormula";
import type { ReactNode } from "react";
import type { BlockImageStyle } from "./block-images";
export default function FormulaFragment({
  content,
  fallback,
  number,
  imageStyle,
}: {
  content: string;
  fallback: ReactNode;
  number?: string;
  imageStyle?: BlockImageStyle;
}) {
  const match = /^\s*\$\$([\s\S]+?)\$\$\s*$/.exec(content);
  return (
    <FormulaRow number={number}>
      {match?.[1].trim() ? (
        <MathFormula
          value={match[1].trim()}
          display
          fallback={fallback}
          pending={<span className="translation-image" style={imageStyle} />}
        />
      ) : (
        fallback
      )}
    </FormulaRow>
  );
}
