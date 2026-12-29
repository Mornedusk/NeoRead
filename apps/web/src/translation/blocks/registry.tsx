import type { ComponentType, ReactNode } from "react";
import type { TranslationBlock } from "@neoread/core";
import type { BlockImageStyle } from "../block-images";
import type {
  BlockKind,
  BlockPresentation,
  DisplayBlock,
} from "./presentation";
import { ReadingMarkdown, Paragraph } from "./Paragraph";
import { References } from "./References";
import { Formula } from "./Formula";
import { Algorithm, Caption, Figure, Table } from "./Figures";

export interface RendererProps {
  block: DisplayBlock;
  view: BlockPresentation;
  translation?: TranslationBlock;
  onCitation?: (blockId: string, label: string) => void;
  formulaNumber?: string;
  image: ReactNode;
  imageStyle?: BlockImageStyle;
}

function Title(props: RendererProps) {
  return (
    <div
      className="translation-title"
      role="heading"
      aria-level={props.block.label === "doc_title" ? 1 : 2}
    >
      <Paragraph {...props} />
    </div>
  );
}

function Abstract(props: RendererProps) {
  return (
    <div className="translation-abstract">
      <Paragraph {...props} />
    </div>
  );
}

function Footnote(props: RendererProps) {
  return (
    <aside className="translation-footnote">
      <Paragraph {...props} />
    </aside>
  );
}

function Original({ block, image }: RendererProps) {
  return image || <ReadingMarkdown content={block.text} />;
}

export const renderers = {
  paragraph: Paragraph,
  title: Title,
  abstract: Abstract,
  footnote: Footnote,
  reference: References,
  formula: Formula,
  original: Original,
  figure: Figure,
  table: Table,
  caption: Caption,
  algorithm: Algorithm,
} satisfies Record<BlockKind, ComponentType<RendererProps>>;
