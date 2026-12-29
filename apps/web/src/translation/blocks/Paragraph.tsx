import { recognizedText } from "../../block-content";
import type { ReactNode } from "react";

import { captionPrefix } from "../reflow";
import {
  citationHref,
  readingLinkTokens,
  ReadingLinkNavigation,
} from "../../reading-links";
import { MessageMarkdown } from "../../chat/MessageMarkdown";
import { markdownSource } from "../../chat/markdown-syntax";

import type { RendererProps } from "./registry";

export function ReadingMarkdown({
  content,
  blockId,
  onCitation,
  resizableTables,
}: {
  content: string;
  blockId?: string;
  onCitation?: (blockId: string, label: string) => void;
  resizableTables?: boolean;
}) {
  return (
    <ReadingLinkNavigation.Provider value={onCitation}>
      <MessageMarkdown
        content={content}
        citationBlockId={onCitation ? blockId : undefined}
        resizableTables={resizableTables}
      />
    </ReadingLinkNavigation.Provider>
  );
}

function sourceText(
  text: string,
  blockId: string,
  onCitation?: (blockId: string, label: string) => void,
  markdown = false,
): ReactNode {
  if (markdown || markdownSource.test(text))
    return (
      <>
        <ReadingMarkdown
          content={text}
          blockId={blockId}
          onCitation={onCitation}
        />
        {text.match(/\s+$/)?.[0]}
      </>
    );
  if (!onCitation) return text;
  return readingLinkTokens(text).map((token, k) =>
    token.label ? (
      <a
        key={k}
        href={citationHref(blockId, token.label)}
        onClick={(event) => {
          event.preventDefault();
          onCitation(blockId, token.label!);
        }}
      >
        {token.text}
      </a>
    ) : (
      token.text
    ),
  );
}

// Style only the leading label. Keep its original characters and spacing
// so that introducing emphasis does not shift any saved UTF-16 offsets.
function captionText(text: string, render: (body: string) => ReactNode) {
  const prefix = captionPrefix(text);
  if (!prefix) return render(text);
  const { label, space, body } = prefix;
  return (
    <>
      <strong>{label}</strong>
      {space}
      {body && render(body)}
    </>
  );
}

export function Paragraph(props: RendererProps & { caption?: boolean }) {
  const {
    block,
    view: { source, target, translation },
    onCitation,
    caption,
  } = props;
  const render = (content: string) => (
    <ReadingMarkdown
      content={content}
      blockId={block.id}
      onCitation={onCitation}
    />
  );
  const renderSource = (text: string) =>
    sourceText(text, block.id, onCitation, !!recognizedText(translation));
  const row = (children: ReactNode) =>
    block.toc ? (
      <div className="toc-row">
        {children}
        <span className="toc-leader" aria-hidden="true" />
        <span className="toc-page"> {block.toc.page}</span>
      </div>
    ) : (
      children
    );
  return (
    <>
      {source &&
        row(
          <div className="reflow-source" data-reflow-source={block.id}>
            {caption ? captionText(source, renderSource) : renderSource(source)}
          </div>,
        )}
      {target?.text &&
        row(
          <div className="translation-target" data-translation-block={block.id}>
            {caption ? captionText(target.text, render) : render(target.text)}
          </div>,
        )}
      {target?.notice && (
        <div className="translation-pending" role="status">
          <span>{target.notice}</span>
        </div>
      )}
    </>
  );
}
