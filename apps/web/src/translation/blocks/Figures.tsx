import { ReadingMarkdown, Paragraph } from "./Paragraph";
import type { RendererProps } from "./registry";

export function Caption(props: RendererProps) {
  if (!props.view.source && !props.view.target) return null;
  return (
    <div className="translation-caption">
      <Paragraph {...props} caption />
    </div>
  );
}

export function Figure(props: RendererProps) {
  return (
    <>
      {props.image}
      <Caption {...props} />
    </>
  );
}

export function Table(props: RendererProps) {
  const {
    view: { tableMarkdown, recognition },
    image,
  } = props;
  return (
    <>
      {tableMarkdown ? (
        <div className="translation-table">
          <ReadingMarkdown content={tableMarkdown} resizableTables />
        </div>
      ) : (
        image
      )}
      {recognition?.notice && (
        <div className="translation-table-status" role="status">
          <span>{recognition.notice}</span>
        </div>
      )}
      <Caption {...props} />
    </>
  );
}

export function Algorithm(props: RendererProps) {
  return (
    <>
      {props.image || (
        <pre className="translation-algorithm">{props.block.text}</pre>
      )}
      <Caption {...props} />
    </>
  );
}
