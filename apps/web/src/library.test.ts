import { expect, it } from "vitest";
import type { Document } from "@neoread/core";
import { filterByTags, tagKey } from "./library";
import { filterPapers, paperTags } from "./papers/model";
const makeDoc = (patch: Partial<Document>): Document => ({
  id: "1",
  type: "pdf",
  title: "Security",
  author: "Alice",
  size: 100,
  createdAt: "2026-10-01",
  lastOpenedAt: "2026-10-02",
  favorite: false,
  percentage: 0,
  category: "paper",
  categorySource: "ai",
  classificationStatus: "done",
  classificationError: "",
  byChapter: true,
  metadata: {},
  readingStatus: "unread",
  noteCount: 0,
  highlightCount: 0,
  openQuestionCount: 0,
  related: [],
  folders: [],
  tags: [],
  ...patch,
});
const documents = [
  makeDoc({
    id: "paper",
    favorite: true,
    tags: ["Web", "安全"],
    percentage: 0.5,
  }),
  makeDoc({ id: "article", category: "article", tags: ["web"], percentage: 1 }),
  makeDoc({
    id: "book",
    category: "book",
    tags: ["安全"],
    title: "A book",
  }),
];
it("shares title, author and tag search with the library without mutating it", () => {
  const jobs = new Map();
  expect(
    filterPapers(documents, "all", " alice 安全 ", "title", jobs).map(
      (d) => d.id,
    ),
  ).toEqual(["book", "paper"]);
  expect(
    filterPapers(documents, "all", "security", "title", jobs, {
      tagFilter: { tags: ["web", "安全"], match: "all" },
    }).map((d) => d.id),
  ).toEqual(["paper"]);
  expect(documents[0].id).toBe("paper");
  expect(
    paperTags(documents).filter((tag) => tag.toLowerCase() === "web"),
  ).toEqual(["Web"]);
});
it("matches saved tag combinations in all/any mode and updates when document tags change", () => {
  const filter = { tags: ["WEB", "安全"], match: "all" as const };
  expect(filterByTags(documents, filter).map((d) => d.id)).toEqual(["paper"]);
  expect(
    filterByTags(documents, { ...filter, match: "any" }).map((d) => d.id),
  ).toEqual(["paper", "article", "book"]);
  const updated = documents.map((d) =>
    d.id === "article" ? { ...d, tags: ["web", "安全"] } : d,
  );
  expect(filterByTags(updated, filter).map((d) => d.id)).toEqual([
    "paper",
    "article",
  ]);
  expect(
    filterByTags(documents, { tags: ["deleted-tag"], match: "all" }),
  ).toEqual([]);
  expect(filter.tags).toEqual(["WEB", "安全"]);
});

it("folds tag case like the server", () => {
  // Go's strings.ToLower has no final sigma and maps İ to i.
  expect(tagKey("ΟΣ")).toBe(tagKey("οσ"));
  expect(tagKey("ΟΣ")).not.toBe(tagKey("ος"));
  expect(tagKey("İ")).toBe("i");
});
