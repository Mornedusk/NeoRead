import { expect, it, vi } from "vitest";
import { importBatch } from "./document-import";
import { importForm } from "@neoread/api/import-form";

const paths = ["A.pdf", "B.pdf", "C.pdf"];
function actions() {
  return {
    upload: vi.fn(async (path: string) => path[0]),
    closed: vi.fn(() => false),
    refresh: vi.fn(),
    open: vi.fn(),
  };
}
it("stops at the first error, refreshes once and opens only successful documents", async () => {
  const batch = actions();
  const error = new Error("failure");
  batch.upload.mockResolvedValueOnce("A").mockRejectedValueOnce(error);
  expect(await importBatch(paths, batch)).toEqual({ imported: ["A"], error });
  expect(batch.upload.mock.calls).toEqual([["A.pdf"], ["B.pdf"]]);
  expect(batch.refresh).toHaveBeenCalledOnce();
  expect(batch.open.mock.calls).toEqual([["A"]]);
  expect(batch.refresh).toHaveBeenCalledBefore(batch.open);
});
it("refreshes one batch and requests opening every success in order", async () => {
  const batch = actions();
  expect((await importBatch(paths, batch)).imported).toEqual(["A", "B", "C"]);
  expect(batch.refresh).toHaveBeenCalledOnce();
  expect(batch.open.mock.calls).toEqual([["A"], ["B"], ["C"]]);
});
it("never refreshes or opens on first failure", async () => {
  const batch = actions();
  const error = new Error("no files");
  batch.upload.mockRejectedValue(error);
  expect(await importBatch(paths, batch)).toEqual({ imported: [], error });
  expect(batch.upload).toHaveBeenCalledOnce();
  expect(batch.refresh).not.toHaveBeenCalled();
  expect(batch.open).not.toHaveBeenCalled();
});
it("stops issuing requests and skips notifications after the window closes", async () => {
  const batch = actions();
  batch.upload.mockImplementationOnce(async () => {
    batch.closed.mockReturnValue(true);
    return "A";
  });
  expect((await importBatch(paths, batch)).imported).toEqual(["A"]);
  expect(batch.upload).toHaveBeenCalledOnce();
  expect(batch.refresh).not.toHaveBeenCalled();
  expect(batch.open).not.toHaveBeenCalled();
});
it.each([
  ["smart:id", { smartCategory: "id" }],
  ["folder:papers", { folder: "papers" }],
  ["books", { folder: "books" }],
  ["", {}],
])("encodes a single destination for %s", (view, fields) => {
  const file = new File(["test"], "paper.pdf");
  expect(Object.fromEntries(importForm(file, view))).toEqual({
    ...fields,
    file,
  });
});
