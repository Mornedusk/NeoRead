// @vitest-environment jsdom
import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "@neoread/api";
import { useReadingFocus } from "./useReadingFocus";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("leases the restored page, coalesces scroll and retires each session", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const send = vi.spyOn(api, "setReadingFocus").mockResolvedValue(undefined);
  const clear = vi.spyOn(api, "clearReadingFocus").mockResolvedValue(undefined);
  let scroll!: (page: number) => void;
  function Reader({ id }: { id: string }) {
    scroll = useReadingFocus(id, useRef({ type: "pdf" as const, page: 250 }));
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => root.render(<Reader id="a" />));
  const first = send.mock.calls[0][0];
  expect(first).toMatchObject({ documentId: "a", page: 250, seq: 1 });
  scroll(251);
  scroll(252);
  vi.advanceTimersByTime(99);
  scroll(252);
  expect(send).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(1);
  expect(send).toHaveBeenLastCalledWith({ ...first, page: 252, seq: 2 });
  scroll(253);
  act(() => root.render(<Reader id="b" />));
  expect(clear).toHaveBeenCalledWith({
    sessionId: first.sessionId,
    generation: first.generation,
    seq: 3,
  });
  const second = send.mock.calls[2][0];
  expect(second.generation).toBeGreaterThan(first.generation);
  expect(second.sessionId).not.toBe(first.sessionId);
  expect(second.documentId).toBe("b");
  vi.advanceTimersByTime(30_000);
  expect(send).toHaveBeenLastCalledWith({ ...second, seq: 2 });
  act(() => root.unmount());
  vi.advanceTimersByTime(60_000);
  expect(send).toHaveBeenCalledTimes(4);
  expect(clear).toHaveBeenCalledTimes(2);
  expect(clear).toHaveBeenLastCalledWith({
    sessionId: second.sessionId,
    generation: second.generation,
    seq: 3,
  });
});

it("orders independent tabs across delayed activation, failed renewal and reactivation", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  let finishA!: () => void;
  const delayed = new Promise<void>((resolve) => {
    finishA = resolve;
  });
  const send = vi
    .spyOn(api, "setReadingFocus")
    .mockResolvedValue(undefined)
    .mockReturnValueOnce(delayed);
  const clear = vi
    .spyOn(api, "clearReadingFocus")
    .mockRejectedValue(new Error("offline"));
  function Tab({ id, active }: { id: string; active: string }) {
    useReadingFocus(
      active === id ? id : "",
      useRef({ type: "pdf" as const, page: 12 }),
    );
    return null;
  }
  const root = createRoot(document.createElement("div"));
  const activate = (id: string) =>
    act(() =>
      root.render(
        <>
          <Tab id="a" active={id} />
          <Tab id="b" active={id} />
        </>,
      ),
    );
  activate("a");
  activate("b");
  const [a, b] = send.mock.calls.map(([request]) => request);
  expect(b.generation).toBeGreaterThan(a.generation);
  expect(clear.mock.calls[0][0]).toEqual({
    generation: a.generation,
    sessionId: a.sessionId,
    seq: 2,
  });
  finishA();
  await delayed;
  send.mockRejectedValueOnce(new Error("offline"));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(send).toHaveBeenLastCalledWith({ ...b, seq: 3 });
  activate("a");
  const next = send.mock.calls.at(-1)![0];
  expect(next.generation).toBeGreaterThan(b.generation);
  expect(next.sessionId).not.toBe(a.sessionId);
  expect(next.seq).toBe(1);
  act(() => root.unmount());
});
