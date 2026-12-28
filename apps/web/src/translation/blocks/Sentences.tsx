import type { ReactNode } from "react";
import type { TranslationBlock } from "@neoread/core";
import { reflowSourceParts } from "../reflow";
import {
  citationHref,
  readingLinkTokens,
  ReadingLinkNavigation,
} from "../../reading-links";
import { LazyMessageMarkdown } from "../../chat/LazyMessageMarkdown";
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
      <LazyMessageMarkdown
        content={content}
        citationBlockId={onCitation ? blockId : undefined}
        resizableTables={resizableTables}
      />
    </ReadingLinkNavigation.Provider>
  );
}

// Route potential formulas and layout scripts to the shared Markdown parser.
export const markdownSource = /\$|\\[([]|[_^]\{/;
function sourceText(
  text: string,
  blockId: string,
  onCitation?: (blockId: string, label: string) => void,
): ReactNode {
  if (markdownSource.test(text))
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
  if (!text.trim()) return null;
  const render = (part: string) => sourceText(part, block.id, onCitation);
  return (
    <div className="reflow-source" data-reflow-source={block.id}>
      {reflowSourceParts(
        text,
        translation,
        text === block.text ? block.mathText : undefined,
      ).map(({ text: part, display }, i) => (
        <span
          key={i}
          className="reflow-sentence"
          data-source-sentence={i}
          data-anchor={display || markdownSource.test(part) ? part : undefined}
        >
          {caption && !i
            ? captionText(display ?? part, render)
            : render(display ?? part)}
        </span>
      ))}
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
  return (
    <>
      {source && (
        <ReflowSource
          block={block}
          text={source}
          caption={caption}
          translation={translation}
          onCitation={onCitation}
        />
      )}
      {!!target?.sentences?.length && (
        <div
          className="translation-sentences"
          data-translation-block={block.id}
        >
          {target.sentences.map(({ target: text }, i) => (
            <div key={i} className="translation-sentence" data-sentence={i}>
              {caption && !i ? captionText(text, render) : render(text)}
            </div>
          ))}
        </div>
      )}
      {target?.notice && (
        <div className="translation-pending" role="status">
          <span>{target.notice}</span>
        </div>
      )}
    </>
  );
}
