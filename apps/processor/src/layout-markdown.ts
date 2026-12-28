interface MarkdownBlock {
  id: string;
  label: string;
  image?: string;
  text: string;
}

export function pageMarkdown(
  page: number,
  blocks: MarkdownBlock[],
  unmatched?: string,
) {
  const sections = [`<!-- page:${page} -->`];
  for (const { id, label, image, text } of blocks) {
    if (image && !(label === "text" && text)) {
      sections.push(
        `<!-- block:${id} type:${label} -->\n[${label}: ${id}](${image})`,
      );
    } else if (text) {
      const heading =
        label === "doc_title" ? "# " : label === "paragraph_title" ? "## " : "";
      sections.push(`<!-- block:${id} -->\n${heading}${text}`);
    }
  }
  if (unmatched)
    sections.push(`<!-- unmatched-text page:${page} -->\n${unmatched}`);
  return sections.join("\n\n");
}
