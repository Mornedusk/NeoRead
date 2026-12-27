// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Document } from "@neoread/core";
import { exportTranslatedPDF } from "./translated-pdf-export";
const mocks = vi.hoisted(() => ({
  markdown: vi.fn(),
  render: vi.fn(),
  print: vi.fn(),
  log: vi.fn(),
  download: vi.fn(),
}));
vi.mock("@neoread/api", () => ({ api: { exportTranslation: mocks.markdown } }));
vi.mock("./markdown-pdf", () => ({
  markdownPrintHTML: mocks.render,
  printMarkdownInBrowser: mocks.print,
}));
vi.mock("./diagnostics", () => ({ reportDiagnostic: mocks.log }));
vi.mock("./download", async (original) => ({
  ...(await original<typeof import("./download")>()),
  saveExportBlob: mocks.download,
  fileTitle: () => "document",
}));
const doc = { id: "private", type: "pdf", title: "PRIVATE" } as Document;
beforeEach(() => {
  vi.clearAllMocks();
  mocks.markdown.mockResolvedValue({ text: async () => "# 译文\n\n正文" });
  mocks.render.mockReturnValue("<html>译文</html>");
  window.neoreadDesktop = {
    markdownPDF: vi.fn().mockResolvedValue(new Uint8Array([1, 2])),
    cancelMarkdownPDF: vi.fn().mockResolvedValue(undefined),
  } as unknown as NonNullable<Window["neoreadDesktop"]>;
});
afterEach(() => {
  delete window.neoreadDesktop;
});
it("renders the same Markdown export without opening the source PDF", async () => {
  const signal = new AbortController().signal;
  expect(await exportTranslatedPDF(doc, signal, vi.fn())).toEqual({
    delivery: "download",
  });
  expect(mocks.markdown).toHaveBeenCalledWith(doc.id, "markdown", signal, {
    annotations: true,
  });
  expect(mocks.render).toHaveBeenCalledWith("# 译文\n\n正文", "document-译文");
  expect(window.neoreadDesktop!.markdownPDF).toHaveBeenCalledWith(
    expect.any(String),
    "<html>译文</html>",
  );
  expect(mocks.download).toHaveBeenCalledOnce();
});
it.each(["snapshot", "layout", "save", "download"])(
  "redacts %s failures",
  async (reason) => {
    const error = new Error("PRIVATE BODY token=secret");
    if (reason === "snapshot") mocks.markdown.mockRejectedValueOnce(error);
    if (reason === "layout")
      mocks.render.mockImplementationOnce(() => {
        throw error;
      });
    if (reason === "save")
      vi.mocked(window.neoreadDesktop!.markdownPDF!).mockRejectedValueOnce(
        error,
      );
    if (reason === "download")
      mocks.download.mockImplementationOnce(() => {
        throw error;
      });
    await expect(
      exportTranslatedPDF(doc, new AbortController().signal, vi.fn()),
    ).rejects.toThrow(error.message);
    const failures = mocks.log.mock.calls
      .map(([e]) => e)
      .filter((e) => e.event.endsWith("failed"));
    expect(failures).toHaveLength(1);
    expect(failures[0].detail).toContain(`reasonCode=${reason}`);
    expect(JSON.stringify(mocks.log.mock.calls)).not.toMatch(/PRIVATE|secret/);
  },
);
it("cancels native rendering and prevents late downloads", async () => {
  const controller = new AbortController();
  vi.mocked(window.neoreadDesktop!.markdownPDF!).mockImplementation(
    async () => {
      controller.abort();
      return new Uint8Array([1]);
    },
  );
  await expect(
    exportTranslatedPDF(doc, controller.signal, vi.fn()),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(window.neoreadDesktop!.cancelMarkdownPDF).toHaveBeenCalledOnce();
  expect(mocks.download).not.toHaveBeenCalled();
  expect(mocks.log).toHaveBeenLastCalledWith(
    expect.objectContaining({ event: "pdf.translation_export.cancelled" }),
  );
});
it("does not read content for an already cancelled request", async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(
    exportTranslatedPDF(doc, controller.signal, vi.fn()),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(mocks.markdown).not.toHaveBeenCalled();
});
