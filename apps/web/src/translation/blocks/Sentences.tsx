import { recognizedText } from "../../block-content";
import type { ReactNode } from "react";
import type { TranslationBlock } from "@neoread/core";
import { reflowSourceParts } from "../reflow";
import {
  citationHref,
  readingLinkTokens,
  ReadingLinkNavigation,
} from "../../reading-links";
import { MessageMarkdown } from "../../chat/MessageMarkdown";
import { markdownSource } from "../../chat/markdown-syntax";
import type { DisplayBlock } from "./presentation";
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
  const label =
    /^((?:fig(?:ure)?\.?|table|图|表)\s*(?:[Ss]?\d+(?:\.\d+)*[a-z]?|[一二三四五六七八九十]+)[.:：、]?)(\s*)/i.exec(
      text,
    );
  if (!label) return render(text);
  const body = text.slice(label[0].length);
  return (
    <>
      <strong>{label[1]}</strong>
      {label[2]}
      {body && render(body)}
    </>
  );
}

export function ReflowSource({
  block,
  translation,
  onCitation,
  text = block.text,
  caption,
}: {
  block: DisplayBlock;
  translation?: TranslationBlock;
  onCitation?: RendererProps["onCitation"];
  text?: string;
  caption?: boolean;
}) {
  const ocr = recognizedText(translation);
  if (!text.trim() && !ocr) return null;
  const render = (part: string) =>
    sourceText(part, block.id, onCitation, !!ocr);
  return (
    <div className="reflow-source" data-reflow-source={block.id}>
      {reflowSourceParts(text, block.ocr && !ocr ? undefined : translation).map(
        ({ text: part, display }, i) => (
          <span
            key={i}
            className="reflow-sentence"
            data-source-sentence={i}
            data-anchor={
              block.toc || block.ocr || display || markdownSource.test(part)
                ? part
                : undefined
            }
          >
            {caption && !i
              ? captionText(display ?? part, render)
              : render(display ?? part)}
          </span>
        ),
      )}
    </div>
  );
}

export function Sentences(props: RendererProps & { caption?: boolean }) {
  const {
    block,
    view: { source, target },
    translation,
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
          <ReflowSource
            block={block}
            text={source}
            caption={caption}
            translation={translation}
            onCitation={onCitation}
          />,
        )}
      {!!target?.sentences?.length &&
        row(
          <div
            className="translation-sentences"
            data-translation-block={block.id}
          >
            {target.sentences.map(({ target: text }, i) => (
              <div key={i} className="translation-sentence" data-sentence={i}>
                {caption && !i ? captionText(text, render) : render(text)}
              </div>
            ))}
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
