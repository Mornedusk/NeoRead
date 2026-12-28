import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { blockImageCache, watchResolution } from "./block-images";
beforeEach(() => {
  let next = 0;
  vi.stubGlobal("URL", {
    createObjectURL: () => "blob:" + ++next,
    revokeObjectURL: vi.fn(),
  });
});
afterEach(() => vi.unstubAllGlobals());
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
it("shares upgrades without aborting a surviving subscriber and reuses the result", async () => {
  const finish: ((blob: Blob) => void)[] = [];
  const render = vi.fn(
    (_id: string, _signal: AbortSignal, _width: number) =>
      new Promise<Blob>((resolve) => finish.push(resolve)),
  );
  const cache = blockImageCache(render);
  const a = vi.fn(),
    b = vi.fn(),
    c = vi.fn();
  const leave = cache.subscribe("id", 600, a);
  cache.subscribe("id", 700, b);
  cache.subscribe("id", 1200, c);
  leave();
  expect(render).toHaveBeenCalledTimes(1);
  expect(render.mock.calls[0][1].aborted).toBe(false);
  finish[0](new Blob());
  await tick();
  expect(render.mock.calls[1][2]).toBe(1280);
  finish[1](new Blob());
  await tick();
  expect(a).not.toHaveBeenCalled();
  expect(b).toHaveBeenCalledWith("blob:2");
  expect(c).toHaveBeenCalledWith("blob:2");
  cache.subscribe("id", 640, a);
  expect(a).toHaveBeenCalledWith("blob:2");
  cache.dispose();
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
});
it("distinguishes failed draws from cancellation and retries at equal width", async () => {
  const render = vi
    .fn()
    .mockRejectedValueOnce(new Error("busy"))
    .mockResolvedValue(new Blob());
  const cache = blockImageCache(render),
    notify = vi.fn();
  cache.subscribe("id", 600, notify);
  await tick();
  expect(notify).toHaveBeenCalledWith(undefined);
  cache.subscribe("id", 600, notify);
  await tick();
  expect(notify).toHaveBeenCalledWith("blob:1");
  const cancelled = vi.fn();
  cache.subscribe("other", 600, cancelled)();
  await tick();
  expect(render.mock.calls[2][1].aborted).toBe(true);
  expect(cancelled).not.toHaveBeenCalled();
  cache.dispose();
});
it("rearms one shared resolution listener for a same-size monitor switch", () => {
  const handlers = new Set<() => void>();
  const matchMedia = vi.fn(() => ({
    addEventListener: (_: string, fn: () => void) => handlers.add(fn),
    removeEventListener: (_: string, fn: () => void) => handlers.delete(fn),
  }));
  vi.stubGlobal("window", { devicePixelRatio: 1, matchMedia });
  const a = vi.fn(),
    b = vi.fn(),
    offA = watchResolution(a),
    offB = watchResolution(b);
  expect(handlers.size).toBe(1);
  Object.assign(window, { devicePixelRatio: 2 });
  [...handlers][0]();
  expect(matchMedia).toHaveBeenLastCalledWith("(resolution: 2dppx)");
  expect(a).toHaveBeenCalledOnce();
  expect(b).toHaveBeenCalledOnce();
  offA();
  offB();
  expect(handlers.size).toBe(0);
});

it("never reports an undersized cached crop as a successful upgrade", async () => {
  const render = vi
    .fn()
    .mockResolvedValueOnce(new Blob())
    .mockRejectedValueOnce(new Error("busy"))
    .mockResolvedValue(new Blob());
  const cache = blockImageCache(render);
  const small = vi.fn(),
    large = vi.fn();
  cache.subscribe("image", 300, small);
  await tick();
  const leave = cache.subscribe("image", 900, large);
  await tick();
  expect(small).toHaveBeenLastCalledWith("blob:1");
  expect(large).toHaveBeenLastCalledWith(undefined);
  cache.subscribe("image", 900, large);
  leave();
  await tick();
  expect(small).toHaveBeenLastCalledWith("blob:2");
  expect(large).toHaveBeenLastCalledWith("blob:2");
  cache.dispose();
});

it("delivers a cached small image once when a queued upgrade leaves while both slots are busy", async () => {
  const finish: ((blob: Blob) => void)[] = [];
  const render = vi.fn(
    () => new Promise<Blob>((resolve) => finish.push(resolve)),
  );
  const cache = blockImageCache(render),
    small = vi.fn(),
    large = vi.fn();
  cache.subscribe("A", 300, small);
  cache.subscribe("B", 300, vi.fn());
  cache.subscribe("C", 300, vi.fn());
  const leave = cache.subscribe("A", 1200, large);
  finish[0](new Blob());
  await tick();
  expect(render).toHaveBeenCalledTimes(3);
  leave();
  expect(small).toHaveBeenCalledWith("blob:1");
  finish[1](new Blob());
  finish[2](new Blob());
  await tick();
  expect(small).toHaveBeenCalledOnce();
  expect(large).not.toHaveBeenCalled();
  expect(render).toHaveBeenCalledTimes(3);
  cache.dispose();
});
