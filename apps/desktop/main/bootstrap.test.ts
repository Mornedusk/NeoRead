import { EventEmitter } from "node:events";
import { beforeEach, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({
  app: undefined as any,
  load: undefined as any,
  create: undefined as any,
  failure: vi.fn(),
}));
vi.mock("electron", () => ({
  get app() {
    return state.app;
  },
  dialog: { showErrorBox: state.failure },
}));
vi.mock("./startup-appearance-cache", () => ({
  openStartupCache: () => ({ appearance: "dark" }),
}));
vi.mock("./startup-window", () => ({
  createStartupWindow: (...args: unknown[]) => state.create(...args),
}));
import { bootstrapDesktop } from "./bootstrap";
beforeEach(() => {
  state.app = Object.assign(new EventEmitter(), {
    isPackaged: true,
    getPath: () => "/isolated",
    setPath: vi.fn(),
    requestSingleInstanceLock: () => true,
    whenReady: async () => {},
    quit: vi.fn(),
  });
  state.load = vi.fn(async () => {});
  state.create = vi.fn(() => ({
    load: state.load,
    nativeWindow: { isDestroyed: () => false, destroy: vi.fn() },
  }));
  state.failure.mockClear();
});
it("creates themed feedback before importing business code and replays early open events", async () => {
  let ready!: () => void;
  state.load.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        ready = resolve;
      }),
  );
  const startDesktop = vi.fn();
  const loadBusiness = vi.fn(() => ({ startDesktop }));
  const running = bootstrapDesktop(loadBusiness);
  state.app.emit("second-instance", {}, ["NeoRead.exe", "example.pdf"], "D:/");
  await Promise.resolve();
  expect(state.create).toHaveBeenCalledWith(
    expect.any(Function),
    "dark",
    undefined,
  );
  expect(loadBusiness).not.toHaveBeenCalled();
  ready();
  await running;
  expect(startDesktop).toHaveBeenCalledOnce();
  expect(startDesktop).toHaveBeenCalledWith(
    expect.objectContaining({
      queued: [{ argv: ["NeoRead.exe", "example.pdf"], cwd: "D:/" }],
    }),
  );
});
it("never starts business initialization after closing the loading window", async () => {
  let ready!: () => void;
  state.load.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        ready = resolve;
      }),
  );
  const loadBusiness = vi.fn();
  const running = bootstrapDesktop(loadBusiness);
  await Promise.resolve();
  state.app.emit("before-quit");
  ready();
  await running;
  expect(loadBusiness).not.toHaveBeenCalled();
  expect(state.app.listenerCount("second-instance")).toBe(0);
});
it("does not create a loading window for a second app instance", async () => {
  state.app.requestSingleInstanceLock = () => false;
  const loadBusiness = vi.fn();
  await bootstrapDesktop(loadBusiness);
  expect(state.app.quit).toHaveBeenCalledOnce();
  expect(state.create).not.toHaveBeenCalled();
  expect(loadBusiness).not.toHaveBeenCalled();
});
it("destroys the native window if first paint fails before the lifecycle takes over", async () => {
  state.load.mockRejectedValueOnce(new Error("renderer exited"));
  const loadBusiness = vi.fn();
  await bootstrapDesktop(loadBusiness);
  expect(loadBusiness).not.toHaveBeenCalled();
  expect(state.failure).toHaveBeenCalledOnce();
  expect(state.app.quit).toHaveBeenCalledOnce();
  expect(
    state.create.mock.results[0].value.nativeWindow.destroy,
  ).toHaveBeenCalledOnce();
});
