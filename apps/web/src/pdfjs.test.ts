import { resolve } from "node:path";
import { build } from "vite";
import { expect, it } from "vitest";

it("links the viewer to the engine even when the render window loads first", async () => {
  // Separate entries force a shared engine chunk. No parent import order
  // (or previously rendered book cover) can initialize PDF.js for the viewer.
  const root = resolve(import.meta.dirname, "..");
  const result = await build({
    root,
    logLevel: "silent",
    build: {
      write: false,
      rollupOptions: {
        input: [
          resolve(root, "src/readers/pdf-render-window.ts"),
          resolve(root, "src/pdfjs.ts"),
        ],
        preserveEntrySignatures: "strict",
      },
    },
  });
  if (!("output" in result)) throw new Error("Expected one production bundle");
  const chunks = result.output.filter((item) => item.type === "chunk");
  function containing(module: string) {
    const matches = chunks.filter((chunk) =>
      chunk.moduleIds.some((id) => id.endsWith("/pdfjs-dist/" + module)),
    );
    expect(matches, module).toHaveLength(1);
    return matches[0];
  }
  const viewer = containing("web/pdf_viewer.mjs");
  const engine = containing("build/pdf.mjs");
  expect(viewer.imports).toContain(engine.fileName);
  expect(viewer.code).not.toContain("globalThis.pdfjsLib");
});
