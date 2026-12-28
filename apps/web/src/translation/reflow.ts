import { sentenceDOM } from "./sentence-dom";
import { accentKeys } from "./reflow-alignment";
import type { TranslationBlock, TranslationSentence } from "@neoread/core";
import { sentenceAnchor } from "@neoread/core";
import { lcsMatches } from "../text-align";
import {
  layoutText,
  markdownSource,
  protectedSpans,
} from "../chat/markdown-syntax";

/** One reflowed source sentence. */
export interface ReflowPart {
  /** Extracted text, which quotes and PDF locations use. */
  text: string;
  /** The layout or model's repaired sentence, mapped back to `text`. */
  display?: string;
}
// Unescaped inline KaTeX, as the translation prompt asks for.
const katex = /(?<!\\)\$[^$]*[^\s$\\][^$]*(?<!\\)\$/;
// Share of extracted characters a repair must keep to be shown as source.
const repairSimilarity = 0.9;
// Longer sentences are not compared; they keep their extracted text.
const repairCells = 1 << 20;
const repairs = new WeakMap<TranslationSentence, boolean>();
/**
 * Whether a sentence shows the model's repaired text. Restored inline math is
 * always shown; other repairs only when they keep nearly every extracted
 * character, so a rewrite never reads as the original.
 */
function showsRepair(sentence: TranslationSentence) {
  const { source, anchor } = sentence;
  if (!anchor || anchor === source) return false;
  if (katex.test(source) && !katex.test(anchor)) return true;
  let shown = repairs.get(sentence);
  if (shown === undefined) {
    const a = repairChars(source),
      b = repairChars(anchor);
    const longest = Math.max(a.length, b.length);
    shown =
      longest > 0 &&
      a.length * b.length <= repairCells &&
      lcsMatches(a, b).filter((j) => j !== undefined).length >=
        longest * repairSimilarity;
    repairs.set(sentence, shown);
  }
  return shown;
}
// Compatibility forms fold math italic letters into plain ones.
const repairChars = (text: string) =>
  Array.from(
    layoutText(text)
      .plain.normalize("NFKC")
      .toLowerCase()
      .replace(/[\s\u00ad]/g, ""),
  );
// Segment only the extracted paragraph. A period followed by a raised
// citation can split differently once the intervening space disappears.
// Advance by non-space UTF-16 units and never split a script across sentences.
function layoutParts(plain: ReflowPart[], mathText?: string): ReflowPart[] {
  if (!mathText) return plain;
  const dense = (s: string) => s.replace(/\s/g, "");
  const layout = layoutText(mathText);
  const content = dense(layout.plain);
  let offset = 0;
  let scriptIndex = 0;
  let at = 0;
  const parts: ReflowPart[] = [];
  for (const part of plain) {
    const start = at;
    const extracted = dense(part.text);
    const visible = content.slice(offset, offset + extracted.length);
    if (extracted !== visible && !accentKeys(extracted, visible)) return plain;
    offset += extracted.length;
    let count = extracted.length;
    while (count > 0 && at < mathText.length) {
      const next = layout.scripts[scriptIndex];
      if (next?.start === at) {
        count -= dense(next.body).length;
        at = next.end;
        scriptIndex++;
      } else if (!/\s/.test(mathText[at++])) count--;
    }
    if (count !== 0) return plain;
    while (at < mathText.length && /\s/.test(mathText[at])) at++;
    const display = mathText.slice(start, at);
    // A model's formula or textual repair has priority. A flattened version
    // of the same layout can recover its physical scripts.
    const model =
      part.display &&
      dense(
        extracted === visible ? part.display : layoutText(part.display).plain,
      );
    const repaired = model && model !== extracted && model !== visible;
    parts.push(repaired || display === part.text ? part : { ...part, display });
  }
  return offset === content.length ? parts : plain;
}

/**
 * Sentence parts shown for a reflowed source paragraph. A completed
 * translation supplies the extracted text of each sentence, so part `i`
 * hovers with translated sentence `i` and quotes still match the PDF text.
 * A sentence the model repaired shows that text instead, when the repair is
 * close to the extracted text. Otherwise the extracted text is split exactly
 * as sentence hover splits untranslated source text.
 */
export function reflowSourceParts(
  text: string,
  translation?: TranslationBlock,
  mathText?: string,
): ReflowPart[] {
  const sentences =
    translation?.status === "complete" && translation.sentences.length
      ? translation.sentences
      : undefined;
  if (!sentences)
    return layoutParts(
      segmentSentences(text).map((s) => ({ text: s.source })),
      mathText,
    );
  const anchors = sentences.map(sentenceAnchor);
  const parts = anchors.map((part, i) => {
    const next = anchors[i + 1] ?? "";
    const space = next && needsSpace(part, next) ? " " : "";
    return showsRepair(sentences[i])
      ? { text: part + space, display: sentences[i].source + space }
      : { text: part + space };
  });
  return layoutParts(parts, mathText);
}

/**
 * A source paragraph with the repairs its translation made, inline formulas
 * as TeX; the same text reflow shows, whether or not reflow is on.
 */
export function restoredSource(text: string, translation?: TranslationBlock) {
  return reflowSourceParts(text, translation)
    .map((part) => part.display ?? part.text)
    .join("")
    .trim();
}

/** A paragraph's complete translation as one string; empty until complete. */
export function translatedText(translation?: TranslationBlock) {
  return translation?.status === "complete"
    ? translation.sentences
        .map((s) => s.target)
        .reduce(
          (all, next) => all + (all && needsSpace(all, next) ? " " : "") + next,
          "",
        )
        .trim()
    : "";
}

/**
 * A reflowed paragraph as copied: its repaired source, a blank line, then its
 * translation.
 */
export function reflowBlockText(text: string, translation?: TranslationBlock) {
  const source = restoredSource(text, translation);
  const target = translatedText(translation);
  return target ? `${source}\n\n${target}` : source;
}

/** The same untranslated split used by sentence hover. */
export function segmentSentences(text: string): TranslationSentence[] {
  if (typeof Intl === "undefined" || !("Segmenter" in Intl))
    return text ? [{ source: text, target: "" }] : [];
  const segments = new Intl.Segmenter(undefined, {
    granularity: "sentence",
  }).segment(text);
  const spans =
    markdownSource.test(text) || /`|~~~/.test(text) ? protectedSpans(text) : [];
  const sentences: TranslationSentence[] = [];
  let i = 0;
  for (const { segment, index } of segments) {
    while (i < spans.length && spans[i].end <= index) i++;
    if (i < spans.length && spans[i].start < index)
      sentences.at(-1)!.source += segment;
    else sentences.push({ source: segment, target: "" });
  }
  return sentences;
}

// Western sentences need a space between them; CJK text and text that already
// carries whitespace does not.
const cjk = /[⺀-鿿가-힯豈-﫿＀-￯　-〿]/;
export function needsSpace(left: string, right: string) {
  const last = left.at(-1) ?? "",
    first = right[0] ?? "";
  return (
    !/\s/.test(last) && !/\s/.test(first) && !cjk.test(last) && !cjk.test(first)
  );
}

/** The element holding a block's reflowed source text, if rendered. */
export function reflowSourceElement(host: HTMLElement, blockId: string) {
  return sentenceDOM(host).source(blockId);
}

/** Whether `host` renders this block's source as reflowed text. */
export function hasReflowSource(host: HTMLElement, blockId: string) {
  return !!reflowSourceElement(host, blockId);
}

/**
 * Text-node ranges of one reflowed source sentence, or of the whole paragraph
 * when `index` is omitted.
 */
export function reflowSourceRanges(
  host: HTMLElement,
  blockId: string,
  index?: number,
): Range[] {
  return sentenceDOM(host).ranges(blockId, "source", index);
}

/** The sentence elements of a reflowed source paragraph. */
export const sentenceNodes = (node: HTMLElement) =>
  Array.from(node.querySelectorAll<HTMLElement>("[data-source-sentence]"));
/** Text as compared across extraction differences: no spaces, lower case. */
export const compact = (text: string) => text.replace(/\s/g, "").toLowerCase();
/** A restored sentence stands for its extracted text; a plain one shows it. */
export const sentenceText = (s: HTMLElement) =>
  s.dataset.anchor ?? s.textContent ?? "";
