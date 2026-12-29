import { recognizedText } from "../block-content";
import { formulaBody, projectUnits, type Token } from "./reflow-alignment";
import { sentenceDOM } from "./sentence-dom";
import type {
  PDFBlock,
  TranslationBlock,
  TranslationSentence,
} from "@neoread/core";
import { sentenceAnchor } from "@neoread/core";
import { lcsMatches } from "../text-align";
import { markdownSource, protectedSpans } from "../chat/markdown-syntax";

/** One reflowed source sentence. */
export interface ReflowPart {
  /** Extracted text, which quotes and PDF locations use. */
  text: string;
  /** The model’s repaired sentence, mapped back to text. */
  display?: string;
  /** Only the paragraph, not its sentence boundaries, was verified. */
  blockOnly?: boolean;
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
    text
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[\s\u00ad]/g, ""),
  );

// OCR can emphasize the figure number. The marker belongs to Markdown,
// while the label and following spaces belong to the visible sentence.
export function captionPrefix(text: string) {
  const match =
    /^(\*\*|__)?((?:fig(?:ure)?\.?|table|图|表)\s*(?:[Ss]?\d+(?:\.\d+)*[a-z]?|[一二三四五六七八九十]+)[.:：、]?)\1(\s*)/i.exec(
      text,
    );
  if (!match) return;
  const [raw, , label, space] = match;
  return { raw, label, space, body: text.slice(raw.length) };
}

function splitAtAnchors(text: string, parts: string[]) {
  let at = 0;
  const result: string[] = [];
  for (const part of parts) {
    const start = at;
    while (at < text.length && /\s/.test(text[at])) at++;
    let value = part.trim();
    if (!start && !text.startsWith(value, at)) {
      const prefix = captionPrefix(text.slice(at));
      const source = captionPrefix(value);
      if (prefix && source && prefix.label === source.label)
        value = (prefix.raw + source.body).trimEnd();
    }
    if (!value || !text.startsWith(value, at)) return;
    at += value.length;
    while (at < text.length && /\s/.test(text[at])) at++;
    result.push(text.slice(start, at));
  }
  if (at !== text.length) return;
  if (parts.length > 1 && markdownSource.test(text)) {
    const spans = protectedSpans(text);
    let i = 0,
      boundary = 0;
    for (const part of result) {
      boundary += part.length;
      while (i < spans.length && spans[i].end <= boundary) i++;
      if (i < spans.length && spans[i].start < boundary) return;
    }
  }
  return result;
}

// Project OCR sentence starts through the same atomic units used by DOM
// selections. Convert dense positions to native UTF-16 only after alignment.
function projectSentences(native: string, shown: string[]) {
  if (native === shown.join("")) return shown;
  const tokens: Token[] = [],
    starts: number[] = [];
  for (const [i, display] of shown.entries()) {
    const prefix = i === 0 && captionPrefix(display);
    const part = prefix ? prefix.label + prefix.space + prefix.body : display;
    starts.push(tokens.length);
    let at = 0;
    const literal = (end: number) => {
      for (const ch of part.slice(at, end)) if (!/\s/.test(ch)) tokens.push(ch);
    };
    if (markdownSource.test(part))
      for (const span of protectedSpans(part, true)) {
        literal(span.start);
        const math = part.slice(span.start, span.end).trim();
        tokens.push({ tex: formulaBody(math) });
        at = span.end;
      }
    literal(part.length);
  }
  const spans = projectUnits(native, tokens);
  const offsets: number[] = [];
  for (let i = 0; i < native.length; i++)
    if (!/\s/.test(native[i])) offsets.push(i);
  // Verify the complete native interval, including the suffix beyond the
  // last OCR token. A missing clause cannot belong to either neighbour.
  const dense = native.replace(/\s/g, "");
  const cuts: number[] = [];
  let covered = 0;
  for (let i = 0; i < starts.length; i++) {
    const end = starts[i + 1] ?? spans.length;
    const first = spans[starts[i]];
    if (!first || first.from < covered) return;
    cuts.push(i === 0 ? 0 : offsets[first.from]);
    for (let j = starts[i]; j < end; j++) {
      const span = spans[j];
      if (!span) {
        const token = tokens[j];
        if (typeof token !== "string" || !/^\p{P}$/u.test(token)) return;
        continue;
      }
      if (
        span.from > covered &&
        /[^\p{P}]/u.test(dense.slice(covered, span.from))
      )
        return;
      covered = span.to;
    }
  }
  if (/[^\p{P}]/u.test(dense.slice(covered))) return;
  return cuts.map((start, i) => native.slice(start, cuts[i + 1]));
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
): ReflowPart[] {
  const sentences =
    translation?.status === "complete" && translation.sentences.length
      ? translation.sentences
      : undefined;
  const ocr = recognizedText(translation);
  if (ocr) {
    const native = text.trim() ? text : ocr;
    const anchors = sentences?.map(sentenceAnchor);
    const display =
      sentences &&
      (splitAtAnchors(
        ocr,
        sentences.map((s) => s.source),
      ) ??
        splitAtAnchors(ocr, sentences.map(sentenceAnchor)));
    const shown = display ?? segmentSentences(ocr).map((s) => s.source);
    const original = anchors && splitAtAnchors(native, anchors);
    if (
      !sentences ||
      display ||
      (original && original.length === shown.length)
    ) {
      const originals = projectSentences(native, shown);
      if (
        originals &&
        (!original || originals.every((part, i) => part === original[i]))
      )
        return originals.map((part, i) => ({ text: part, display: shown[i] }));
    }
    return [{ text: native, display: ocr, blockOnly: true }];
  }
  if (!sentences)
    return segmentSentences(text).map((s) => ({ text: s.source }));
  const anchors = sentences.map(sentenceAnchor);
  return anchors.map((part, i) => {
    const next = anchors[i + 1] ?? "";
    const space = next && needsSpace(part, next) ? " " : "";
    return showsRepair(sentences[i])
      ? { text: part + space, display: sentences[i].source + space }
      : { text: part + space };
  });
}

// Lazily project only rows used by PDF hit testing or selection. Avoid
// inventing sentence offsets when only the entire paragraph was aligned.
const projected = new WeakMap<
  TranslationBlock,
  { text: string; row?: TranslationBlock }
>();
export function nativeTranslation(text: string, translation: TranslationBlock) {
  if (!recognizedText(translation)) return translation;
  const cached = projected.get(translation);
  if (cached?.text === text) return cached.row;
  const parts = reflowSourceParts(text, translation);
  const row =
    !parts[0]?.blockOnly && parts.length === translation.sentences.length
      ? {
          ...translation,
          sentences: translation.sentences.map((sentence, i) => ({
            ...sentence,
            anchor: parts[i].text,
          })),
        }
      : undefined;
  projected.set(translation, { text, row });
  return row;
}

/**
 * A source paragraph with the repairs its translation made, inline formulas
 * as TeX; the same text reflow shows, whether or not reflow is on.
 */
export function restoredSource(text: string, translation?: TranslationBlock) {
  const ocr = recognizedText(translation);
  if (ocr) return ocr.trim();
  return reflowSourceParts(text, translation)
    .map((part) => part.display ?? part.text)
    .join("")
    .trim();
}

/** A paragraph's complete translation as one string; empty until complete. */
export function translatedText(translation?: TranslationBlock) {
  return translation?.status === "complete"
    ? joinTargets(translation.sentences.map((s) => s.target))
    : "";
}

function joinTargets(parts: string[]) {
  return parts
    .reduce(
      (all, next) => all + (all && needsSpace(all, next) ? " " : "") + next,
      "",
    )
    .trim();
}

// A contents entry has one selectable title. The OCR line and any page
// emitted separately by the model are not additional sentence anchors.
export function readingTranslation(
  block: Pick<PDFBlock, "toc"> | undefined,
  row: TranslationBlock | undefined,
): TranslationBlock | undefined {
  const toc = block?.toc;
  if (!toc || !row) return row;
  const parts = row.sentences.map((s) => s.target.trim()).filter(Boolean);
  if (parts.length > 1 && parts.at(-1) === toc.page) parts.pop();
  let target = joinTargets(parts);
  // A bare numeric suffix may be part of the title, e.g. 第 3.
  if (target.endsWith(toc.page)) {
    const prefix = target.slice(0, -toc.page.length);
    const clean = prefix.replace(/(?:[.·…][\t\p{Zs}]*){2,}$/u, "");
    if (clean !== prefix) target = clean.trimEnd();
  }
  const projected = {
    ...row,
    ocrText: undefined,
    sentences: target ? [{ source: toc.title, target }] : [],
  };
  return projected;
}

export function reflowBlockText(
  block: Pick<PDFBlock, "text" | "toc">,
  translation?: TranslationBlock,
  side: "source" | "target" | "both" = "both",
) {
  const { toc } = block;
  const target =
    side === "source"
      ? ""
      : translatedText(readingTranslation(block, translation));
  const translated = toc && target ? target + " " + toc.page : target;
  if (side === "target" && translated) return translated;
  const source = toc?.title ?? restoredSource(block.text, translation);
  const original = toc ? source + " " + toc.page : source;
  return translated ? original + "\n\n" + translated : original;
}

/** The same untranslated split used by sentence hover. */
export function segmentSentences(text: string): TranslationSentence[] {
  if (typeof Intl === "undefined" || !("Segmenter" in Intl))
    return text ? [{ source: text, target: "" }] : [];
  const segments = new Intl.Segmenter(undefined, {
    granularity: "sentence",
  }).segment(text);
  const prefixEnd = captionPrefix(text)?.raw.length ?? 0;
  const spans =
    markdownSource.test(text) || /`|~~~/.test(text) ? protectedSpans(text) : [];
  const sentences: TranslationSentence[] = [];
  let i = 0;
  for (const { segment, index } of segments) {
    while (i < spans.length && spans[i].end <= index) i++;
    if (
      (index > 0 && index <= prefixEnd) ||
      (i < spans.length && spans[i].start < index)
    )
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
