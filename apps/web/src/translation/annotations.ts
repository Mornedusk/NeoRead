import { formulaCoordinates } from "./formula-coordinates";
import { sentenceDOM } from "./sentence-dom";
import { completedTranslations } from "./sentence-links";
import { sentenceIndexesIn, textOffset } from "./dom-ranges";
import type {
  Annotation,
  TranslationBlock,
  TranslationLocation,
} from "@neoread/core";

export function textRange(
  root: HTMLElement,
  start: number,
  end: number,
): Range | undefined {
  if (start < 0 || end <= start) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let offset = 0,
    first: { node: Text; offset: number } | undefined;
  let node: Node | null;
  while ((node = walker.nextNode())) {
    const size = node.textContent?.length ?? 0;
    if (!first && start < offset + size)
      first = { node: node as Text, offset: start - offset };
    if (first && end <= offset + size) {
      const range = document.createRange();
      range.setStart(first.node, first.offset);
      range.setEnd(node, end - offset);
      return range;
    }
    offset += size;
  }
}

// Before layout scripts were typeset, their delimiters counted towards saved
// UTF-16 offsets. Reconstruct that exact snapshot from the actual AST output
// (including the unexpanded citation range), never by searching for the quote.
export function scriptRange(
  root: HTMLElement,
  saved: string,
  start: number,
  end: number,
) {
  const current = root.textContent ?? "";
  let raw = "",
    at = 0;
  const spans = Array.from(
    root.querySelectorAll<HTMLElement>("[data-script]"),
    (node) => {
      const range = document.createRange();
      range.selectNode(node);
      const offset = textOffset(root, range);
      raw += current.slice(at, offset);
      const from = raw.length;
      raw += node.dataset.script!;
      at = offset + range.toString().length;
      return { from, to: raw.length, offset, after: at };
    },
  );
  raw += current.slice(at);
  if (!spans.length || !saved.endsWith(raw)) return;
  const map = (index: number, right: boolean) => {
    const pos = index - (saved.length - raw.length);
    for (const { from, to, offset, after } of spans) {
      if (pos <= from) return offset - (from - pos);
      if (pos >= to) continue;
      if (pos <= from + 2) return offset;
      if (pos === to - 1) return after;
      // An expanded citation is one source span.
      return to - from - 3 === after - offset
        ? offset + pos - from - 2
        : right
          ? after
          : offset;
    }
    return current.length - (raw.length - pos);
  };
  return textRange(root, map(start, false), map(end, true));
}

// Source hashes prevent old marks from being attached to unrelated regenerated text.
export function translatedAnnotationRanges(
  host: HTMLElement,
  annotations: Annotation[],
  translations: TranslationBlock[] | ReadonlyMap<string, TranslationBlock>,
) {
  const byId = Array.isArray(translations)
    ? completedTranslations(translations)
    : translations;
  const dom = sentenceDOM(host);
  const result: { annotation: Annotation; range: Range }[] = [];
  for (const annotation of annotations) {
    const mark = annotation.location.translation;
    if (!mark) continue;
    const parts: NonNullable<TranslationLocation["ranges"]> = mark.ranges ?? [
      { ...mark, quote: annotation.quote },
    ];
    for (const part of parts) {
      const translation = byId.get(part.blockId);
      if (!translation || translation.sourceHash !== part.sourceHash) continue;
      const node = dom.target(part.blockId);
      if (!node) continue;
      if (part.recovered) {
        const range = recoveredAnnotationRange(
          node,
          part.sentenceIndexes,
          part.wholeSentence ? "" : part.matchedQuote || "",
        );
        if (range) result.push({ annotation, range });
        continue;
      }
      const range = savedRange(node, part, translation);
      if (range) result.push({ annotation, range });
    }
  }
  return result;
}

// Old parallel rows included table text or recognition status before the
// sentences. Only an exact suffix proves the shift, even if the unshifted
// offset happens to spell the same quote in another sentence.
function savedRange(
  node: HTMLElement,
  part: NonNullable<TranslationLocation["ranges"]>[number],
  translation: TranslationBlock,
) {
  const saved = part.renderedText;
  if (saved && node.querySelector("[data-tex]")) {
    const projection = formulaCoordinates(node);
    if (
      saved === projection.text &&
      saved.slice(part.start, part.end).trim() === part.quote.trim()
    ) {
      return textRange(node, ...projection.restore(part.start, part.end));
    }
  }
  const current = node.textContent ?? "";
  let range: Range | undefined;
  if (saved && saved !== current) {
    if (
      !current ||
      saved.slice(part.start, part.end).trim() !== part.quote.trim()
    )
      return;
    if (
      part.targetText &&
      part.targetText !== translation.sentences.map((s) => s.target).join("")
    )
      return;
    const shift = saved.length - current.length;
    range = saved.endsWith(current)
      ? textRange(node, part.start - shift, part.end - shift)
      : scriptRange(node, saved, part.start, part.end);
    if (!range) return;
    const indexes = sentenceIndexesIn(node, range);
    if (
      !indexes.length ||
      indexes.length !== part.sentenceIndexes.length ||
      indexes.some((i, k) => i !== part.sentenceIndexes[k])
    )
      return;
  } else {
    range = textRange(node, part.start, part.end);
    if (!range || range.toString().trim() !== part.quote.trim()) return;
  }
  return range;
}

// Recovery has already selected and persisted the sentence window on the
// server. Drawing only resolves that window in the current formatted DOM.
function recoveredAnnotationRange(
  root: HTMLElement,
  indexes: number[],
  quote: string,
): Range | undefined {
  const sentences = indexes.map((i) =>
    root.querySelector<HTMLElement>(`[data-sentence="${i}"]`),
  );
  if (!sentences.length || sentences.some((node) => !node)) return;
  const range = document.createRange();
  range.setStart(sentences[0]!, 0);
  const last = sentences.at(-1)!;
  range.setEnd(last, last.childNodes.length);
  const before = document.createRange();
  before.selectNodeContents(root);
  before.setEnd(range.startContainer, range.startOffset);
  const base = before.toString().length;
  const text = range.toString();
  const whole = () => textRange(root, base, base + text.length);
  if (!quote) return whole();
  let start = text.indexOf(quote);
  if (start >= 0)
    return textRange(root, base + start, base + start + quote.length);
  const normalize = (value: string) => {
    let text = "";
    const offsets: number[] = [];
    for (let i = 0; i < value.length; i++) {
      if (/\s/u.test(value[i])) continue;
      const code = value.charCodeAt(i);
      text +=
        code >= 0xff01 && code <= 0xff5e
          ? String.fromCharCode(code - 0xfee0)
          : value[i];
      offsets.push(i);
    }
    return { text, offsets };
  };
  const normalized = normalize(text),
    needle = normalize(quote).text;
  start = needle ? normalized.text.indexOf(needle) : -1;
  if (start >= 0)
    return textRange(
      root,
      base + normalized.offsets[start],
      base + normalized.offsets[start + needle.length - 1] + 1,
    );
  // Markdown/KaTeX can change the visible character stream. The persisted
  // source-aligned sentence remains the safe fallback for a missing phrase.
  return whole();
}
