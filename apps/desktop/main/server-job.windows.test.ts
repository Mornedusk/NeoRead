import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

describe.runIf(process.platform === "win32")("Windows server job", () => {
  let directory: string;
  let launcher: string;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "neoread-job-"));
    launcher = join(directory, "job.exe");
    execFileSync(
      "go",
      [
        "build",
        "-trimpath",
        "-o",
        launcher,
        "../desktop/server-job_windows.go",
      ],
      {
        cwd: new URL("../../server/", import.meta.url),
        windowsHide: true,
      },
    );
  }, 60000);
  afterAll(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("forwards stdin EOF and preserves the server exit code", async () => {
    const owner = spawn(
      launcher,
      [
        process.execPath,
        "-e",
        "process.stdin.resume().on('end', () => process.exit(17))",
      ],
      { windowsHide: true },
    );
    const closed = once(owner, "close");
    owner.stdin.end();
    expect(await closed).toEqual([17, null]);
  });

  it.each(["force", "EOF"])(
    "reaps the server and its child on %s",
    async (mode) => {
      // Both descendants outlive the orphan deadline unless the Job kills them.
      // Keep their lifetimes finite even if ownership regresses.
      const script = `
      require("node:child_process").spawn(process.execPath, ["-e",
        "console.log(process.ppid, process.pid); setTimeout(() => {}, 45000)"
      ], { stdio: "inherit", windowsHide: true });
    `;
      const owner = spawn(launcher, [process.execPath, "-e", script], {
        windowsHide: true,
      });
      const closed = once(owner, "close");
      const output = createInterface({ input: owner.stdout });
      try {
        const [line] = await once(output, "line");
        const descendants = String(line).split(" ").map(Number);
        expect(new Set([owner.pid, ...descendants]).size).toBe(3);
        for (const pid of descendants) expect(process.kill(pid, 0)).toBe(true);
        if (mode === "force") expect(owner.kill("SIGKILL")).toBe(true);
        else owner.stdin.end();
        const [code, signal] = await closed;
        if (mode === "EOF") expect(code).toBe(1);
        else expect(signal).toBe("SIGKILL");
        for (const pid of descendants)
          expect(() => process.kill(pid, 0)).toThrow(
            expect.objectContaining({ code: "ESRCH" }),
          );
      } finally {
        output.close();
        if (owner.exitCode === null && owner.signalCode === null)
          owner.kill("SIGKILL");
      }
    },
    40000,
  );
});
