import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import type { ReadingRegion } from "./layout";

const entry = fileURLToPath(new URL("../dist/main.mjs", import.meta.url));
const paper = fileURLToPath(
  new URL(
    "../../server/internal/neoread/example-paper/paper.pdf",
    import.meta.url,
  ),
);
const desktop = join(homedir(), "Desktop");
const book =
  existsSync(desktop) &&
  readdirSync(desktop).find((name) =>
    /Fortney.*Visual Introduction.*\.pdf$/i.test(name),
  );

async function paragraphs(input: string, first: number) {
  const dir = await mkdtemp(join(tmpdir(), "neoread-math-"));
  try {
    execFileSync(
      process.execPath,
      [
        entry,
        "--input",
        input,
        "--from-page",
        String(first),
        "--to-page",
        String(first + 1),
        "--output",
        dir,
      ],
      { timeout: 60000, stdio: ["ignore", "ignore", "pipe"] },
    );
    const { blocks }: { blocks: (ReadingRegion & { image?: string })[] } =
      JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
    const text = blocks.filter((b) => b.label === "text");
    for (const block of text) {
      expect(block).not.toHaveProperty("cropBounds");
      if (block.ocr) {
        expect(block.text).toBeTruthy();
        expect(
          (await readFile(join(dir, block.image!))).subarray(1, 4).toString(),
        ).toBe("PNG");
      } else expect(block.image).toBeUndefined();
    }
    return text;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

it.skipIf(!existsSync(entry))(
  "keeps Attention authors, references and ordinary prose native",
  async () => {
    const blocks = await paragraphs(paper, 1);
    const authors = blocks.filter((b) => b.text.includes("@"));
    expect(authors).toHaveLength(8);
    for (const author of authors) expect(author.ocr).toBeUndefined();
    expect(
      blocks.find((b) => b.text.startsWith("Recurrent neural networks")),
    ).toMatchObject({ label: "text" });
    expect(
      blocks.find((b) => b.text.startsWith("Recurrent neural networks"))?.ocr,
    ).toBeUndefined();
    expect(blocks.find((b) => b.text.startsWith("Recurrent models"))?.ocr).toBe(
      true,
    );
  },
  70000,
);

it.skipIf(!book || !existsSync(entry))(
  "crops Fortney exercises while retaining the native text",
  async () => {
    if (!book) return;
    const blocks = await paragraphs(join(desktop, book), 77);
    for (let i = 18; i <= 25; i++)
      expect(
        blocks.find((b) => b.text.includes("Question 2." + i)),
      ).toMatchObject({ ocr: true, label: "text" });
    const prose = blocks.find((b) =>
      b.text.startsWith("Vectors and vector fields"),
    );
    expect(prose).toBeDefined();
    expect(prose?.ocr).toBeUndefined();
  },
  70000,
);
