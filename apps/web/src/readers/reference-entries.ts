const marker =
  /\[(?<bracket>\d{1,3}|[A-Za-z][A-Za-z+-]{0,15}\d{2,4}[a-z]?)\]|\((?<paren>\d{1,3})\)|(?<dot>\d{1,3})\.(?=\s+[\p{L}"“‘'])|\^\{(?<sup>\d{1,3})\}|(?<bare>\d{1,3})(?=\s+[\p{Lu}"“‘'])/gu;

function clean(text: string) {
  return text
    .trim()
    .replace(/([A-Za-z])(?:-\s+|\u00ad\s*)(?=[a-z])/g, "$1")
    .replace(/\s+([,.;:!?])/g, "$1");
}

/** Infer a list only from a leading marker. Issue numbers, page ranges and
 * years inside a citation cannot start a second numbering scheme. */
export function referenceEntries(raw: string) {
  const text = raw.trim();
  const entries: {
    marker: string;
    label?: string;
    text: string;
    offset: number;
  }[] = [];
  let start = 0;
  let format: string | undefined;
  for (const match of text.matchAll(marker)) {
    const at = match.index;
    const previous = entries.at(-1);
    if (!previous && at !== 0) break;
    const [style, label] = Object.entries(match.groups!).find(
      ([, label]) => label,
    )!;
    format ??= style;
    if (style !== format) continue;
    if (previous) {
      if (!/[\s.。;]$/.test(text[at - 1])) continue;
      if (style === "bracket" && /[.,;:。]/.test(text[at + match[0].length]))
        continue;
      // Bare and parenthesized numbers also appear in volume/page metadata.
      // Only accept the next ordinal at a sentence or line boundary.
      if (style !== "bracket") {
        if (Number(label) !== Number(previous.label) + 1) continue;
        const before = text.slice(start, at);
        if (
          !/(?:[.。;]|\n)\s*$/.test(before) ||
          /\b(?:pp?|vol|no)\.\s*$/i.test(before)
        )
          continue;
      }
      previous.text = clean(text.slice(start, at));
    }
    entries.push({
      marker: style === "sup" ? label : match[0],
      label,
      text: "",
      offset: at,
    });
    start = at + match[0].length;
  }
  const last = entries.at(-1);
  if (last) last.text = clean(text.slice(start));
  else if (text) entries.push({ marker: "", text: clean(text), offset: 0 });
  return entries;
}
