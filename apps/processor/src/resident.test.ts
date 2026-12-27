import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const entry = fileURLToPath(new URL("../dist/main.mjs", import.meta.url));
const input = fileURLToPath(
  new URL("../../web/public/samples/reading-notes.pdf", import.meta.url),
);
const test = it.skipIf(!existsSync(entry));

test("exits on invalid input even while the supervisor keeps stdin open", async () => {
  const child = spawn(process.execPath, [entry, "--resident"], {
    timeout: 8000,
  });
  child.stdout.resume();
  child.stderr.resume();
  const exit = once(child, "exit");
  child.stdin.write(JSON.stringify({ id: "invalid", args: [] }) + "\n");
  expect(await exit).toEqual([1, null]);
}, 12000);

test("uses one session across jobs and confines a skipped render to its own job", async () => {
  const dir = await mkdtemp(join(tmpdir(), "neoread-resident-"));
  try {
    const jobs = ["skipped", "full"].map((id) => ({
      id,
      args: [
        "--input",
        input,
        "--output",
        join(dir, id),
        ...(id === "skipped" ? ["--skip-render", "1"] : []),
      ],
    }));
    const child = spawnSync(process.execPath, [entry, "--resident"], {
      env: { ...process.env, ORT_DISABLE_TELEMETRY: "1" },
      encoding: "utf8",
      input: jobs.map((job) => JSON.stringify(job)).join("\n") + "\n",
      timeout: 60000,
      maxBuffer: 64 << 20,
    });
    expect(child.status).toBe(0);
    const events = child.stdout
      .trim()
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line));
    expect(events.filter((e) => e.stage === "session_create")).toHaveLength(1);
    expect(events.filter((e) => e.event === "result").map((e) => e.id)).toEqual(
      ["skipped", "full"],
    );
    const pages = events.filter((e) => e.event === "page");
    expect(pages.map((e) => e.page)).toEqual([1, 2, 1, 2]);
    expect(pages[0].regions).toBe(0);
    expect(pages[2].regions).toBeGreaterThan(0);
    const markdown = await readFile(join(dir, "skipped", "paper.md"), "utf8");
    expect(markdown).toContain("<!-- unmatched-text page:1 -->");
    expect(markdown).not.toContain("<!-- block:p1-");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 70000);
