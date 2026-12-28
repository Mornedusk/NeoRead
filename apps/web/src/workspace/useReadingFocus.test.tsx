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
  expect(send.mock.calls[2][0]).toEqual({
    ...first,
    documentId: "",
    page: 0,
    seq: 3,
  });
  const second = send.mock.calls[3][0];
  expect(second.sessionId).not.toBe(first.sessionId);
  expect(second.documentId).toBe("b");
  vi.advanceTimersByTime(30_000);
  expect(send).toHaveBeenLastCalledWith({ ...second, seq: 2 });
  act(() => root.unmount());
  vi.advanceTimersByTime(60_000);
  expect(send).toHaveBeenCalledTimes(6);
  expect(send).toHaveBeenLastCalledWith({
    ...second,
    documentId: "",
    page: 0,
    seq: 3,
  });
});
