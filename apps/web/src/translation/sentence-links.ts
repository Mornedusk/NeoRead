import { passageText } from "../readers/pdf-sentence-matching";
import type {
  PDFLocation,
  PDFPassage,
  PDFSentenceLink,
  ReaderSelection,
  TranslationBlock,
} from "@neoread/core";
import { sentenceAnchor } from "@neoread/core";

export function sentenceLink(
  links: PDFSentenceLink[],
  translations: TranslationBlock[] | ReadonlyMap<string, TranslationBlock>,
  origin: "source" | "translation",
): PDFLocation["sentenceLink"] {
  const byId = Array.isArray(translations)
    ? completedTranslations(translations)
    : translations;
  const parts = links.flatMap((link) => {
    const block = byId.get(link.blockId);
    if (!block) return [];
    return [...new Set(link.sentenceIndexes)].flatMap((sentenceIndex) => {
      const sentence = block.sentences[sentenceIndex];
      return sentence
        ? [
            {
              blockId: block.blockId,
              sourceHash: block.sourceHash,
              sentenceIndex,
              ...sentence,
            },
          ]
        : [];
    });
  });
  return parts.length ? { origin, parts } : undefined;
}

export function validParts(
  link: PDFLocation["sentenceLink"],
  translations: TranslationBlock[],
) {
  const byId = completedTranslations(translations);
  return (link?.parts ?? []).filter((part) => {
    const t = byId.get(part.blockId);
    if (t?.sourceHash !== part.sourceHash) return false;
    const sentence = t?.sentences[part.sentenceIndex];
    // Keep the saved excerpt in notes, but never attach it to a changed translation.
    return sentence?.source === part.source && sentence.target === part.target;
  });
}

// Hit-testing may walk every sentence of a paragraph. Build its normalized
// source offsets once, in sentence order.
const offsets = new WeakMap<TranslationBlock, number[]>();
export function sourcePassage(
  block: TranslationBlock,
  index: number,
): PDFPassage {
  let starts = offsets.get(block);
  if (!starts) {
    let offset = 0;
    starts = block.sentences.map((sentence) => {
      const start = offset;
      offset += passageText(sentenceAnchor(sentence)).length;
      return start;
    });
    offsets.set(block, starts);
  }
  return {
    blockId: block.blockId,
    sources: [sentenceAnchor(block.sentences[index])],
    sourceOffset: starts[index],
  };
}

export function linkTranslatedSelection(
  selection: ReaderSelection,
  translations: TranslationBlock[],
): ReaderSelection {
  if (selection.location.type !== "pdf" || !selection.location.translation)
    return selection;
  if (selection.location.sentenceLink) return selection;
  const mark = selection.location.translation;
  const byId = completedTranslations(translations);
  const ranges = (mark.ranges ?? [mark]).filter(
    (part) => byId.get(part.blockId)?.sourceHash === part.sourceHash,
  );
  return {
    ...selection,
    location: {
      ...selection.location,
      sentenceLink: sentenceLink(ranges, byId, "translation"),
    },
  };
}

export function completedTranslations(translations: TranslationBlock[]) {
  return new Map(
    translations
      .filter((t) => t.status === "complete")
      .map((t) => [t.blockId, t]),
  );
}
