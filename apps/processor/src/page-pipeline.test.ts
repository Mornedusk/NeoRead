import { expect, it, vi } from "vitest";
import { processPagePipeline } from "./page-pipeline";

it("prepares exactly one page ahead during inference and emits in order", async () => {
  const calls: string[] = [];
  let release!: () => void;
  const secondReady = new Promise<void>((resolve) => {
    release = resolve;
  });
  await processPagePipeline(
    1,
    3,
    1,
    async (n) => {
      calls.push("prepare " + n);
      if (n === 2) release();
      return {
        n,
        dispose() {
          calls.push("dispose " + n);
        },
      };
    },
    async ({ n }) => {
      calls.push("infer " + n);
      if (n === 1) await secondReady;
      return n;
    },
    async ({ n }, result) => {
      expect(result).toBe(n);
      calls.push("output " + n);
    },
    false,
  );
  expect(calls).toEqual([
    "prepare 1",
    "infer 1",
    "prepare 2",
    "output 1",
    "dispose 1",
    "infer 2",
    "prepare 3",
    "output 2",
    "dispose 2",
    "infer 3",
    "output 3",
    "dispose 3",
  ]);
});

it.each(["prepare", "infer", "output"])(
  "drains and cleans both slots on %s failure",
  async (stage) => {
    const disposed: number[] = [];
    let finished = false;
    await expect(
      processPagePipeline(
        1,
        4,
        1,
        async (n) => {
          if (n === 2 && stage === "prepare") throw Error(stage);
          return {
            dispose() {
              disposed.push(n);
            },
          };
        },
        async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          finished = true;
          if (stage === "infer") throw Error(stage);
        },
        async () => {
          throw Error("output");
        },
        false,
      ),
    ).rejects.toThrow(stage);
    expect(finished).toBe(true);
    expect(disposed).toEqual(stage === "prepare" ? [1] : [1, 2]);
  },
);

it("stops a scan probe without rendering another page", async () => {
  const dispose = vi.fn();
  const prepare = vi.fn(async (n: number) => ({ dispose, n }));
  await processPagePipeline(
    3,
    15,
    4,
    prepare,
    async (p) => p.n,
    async (_, n) => n === 7,
    true,
  );
  expect(prepare.mock.calls.map(([n]) => n)).toEqual([3, 7]);
  expect(dispose).toHaveBeenCalledTimes(2);
});
