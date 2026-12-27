import type { Document, TagFilter } from "@neoread/core";

/** Fold case like the server's Go strings.ToLower, which has no final sigma. */
export const tagKey = (name: string) =>
  name
    .replace(/[\u03a3\u0130]/g, (c) => (c === "\u03a3" ? "σ" : "i"))
    .toLowerCase();
export const sameTag = (a: string, b: string) => tagKey(a) === tagKey(b);

export function displayTitleTranslation(doc: Document) {
  const translation = doc.metadata.translatedTitle?.trim();
  if (!translation) return;
  const normalize = (title: string) =>
    title.trim().replace(/\s+/g, " ").toLowerCase();
  if (normalize(translation) !== normalize(doc.title)) return translation;
}

export function filterByTags(documents: Document[], filter: TagFilter) {
  if (!filter.tags.length) return documents;
  return documents.filter((document) => {
    const tags = new Set(document.tags.map(tagKey));
    const matches = (tag: string) => tags.has(tagKey(tag));
    return filter.match === "any"
      ? filter.tags.some(matches)
      : filter.tags.every(matches);
  });
}
