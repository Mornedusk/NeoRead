import { expect, it } from "vitest";
import { pageMarkdown } from "./layout-markdown";

it("serializes page, headings, crops and unmatched text in reading order", () => {
  expect(
    pageMarkdown(
      2,
      [
        { id: "a", label: "doc_title", text: "Title" },
        { id: "b", label: "paragraph_title", text: "Section" },
        { id: "c", label: "text", text: "Body", image: "assets/c.png" },
        { id: "d", label: "table", text: "A", image: "assets/d.png" },
        { id: "e", label: "text", text: "" },
      ],
      "Loose",
    ),
  ).toBe(`<!-- page:2 -->

<!-- block:a -->
# Title

<!-- block:b -->
## Section

<!-- block:c -->
Body

<!-- block:d type:table -->
[table: d](assets/d.png)

<!-- unmatched-text page:2 -->
Loose`);
  expect(pageMarkdown(3, [])).toBe("<!-- page:3 -->");
});
