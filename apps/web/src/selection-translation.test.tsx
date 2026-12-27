// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReaderSelection } from "@neoread/core";
import { api } from "@neoread/api";
import { texText } from "./chat/tex-text";
import { SelectionTranslation } from "./SelectionTranslation";
vi.mock("@neoread/api", () => ({ api: { translateSelection: vi.fn() } }));
const first: ReaderSelection = {
  text: "one",
  context: { before: "before", after: "after" },
  location: { type: "pdf", page: 1 },
  anchor: { x: 100, top: 80, bottom: 100 },
};
const second = { ...first, text: "two" };
let root: Root, host: HTMLDivElement;
const close = vi.fn();
const render = async (selection: ReaderSelection | null) => {
  await act(async () =>
    root.render(<SelectionTranslation selection={selection} onClose={close} />),
  );
};
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.mocked(api.translateSelection).mockReset();
  close.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
it("cancels replaced and closed requests and ignores late results", async () => {
  const pending: ((value: { text: string }) => void)[] = [];
  vi.mocked(api.translateSelection).mockImplementation(
    () => new Promise((resolve) => pending.push(resolve)),
  );
  await render(first);
  expect(api.translateSelection).toHaveBeenCalledWith(
    first,
    expect.any(AbortSignal),
  );
  await render(second);
  expect(vi.mocked(api.translateSelection).mock.calls[0][1].aborted).toBe(true);
  await act(async () => pending[0]({ text: "旧结果" }));
  expect(document.body.textContent).not.toContain("旧结果");
  await act(async () => pending[1]({ text: "新结果" }));
  expect(document.body.textContent).toContain("新结果");
  await render(null);
  expect(vi.mocked(api.translateSelection).mock.calls[1][1].aborted).toBe(true);
});
it("shows failures and closes on scroll without action buttons", async () => {
  vi.mocked(api.translateSelection).mockRejectedValueOnce(
    new Error("模型不可用"),
  );
  await render(first);
  expect(document.querySelector('[role="status"]')?.textContent).toBe(
    "模型不可用",
  );
  expect(document.querySelector(".message-markdown")).toBeNull();
  expect(
    document.querySelector("[data-selection-translation] button"),
  ).toBeNull();
  expect(api.translateSelection).toHaveBeenCalledTimes(1);
  await act(async () => window.dispatchEvent(new Event("scroll")));
  expect(close).toHaveBeenCalledOnce();
});

it("renders inline and display math and preserves TeX for copying", async () => {
  vi.mocked(api.translateSelection).mockResolvedValueOnce({
    text: "维度 $d_k$\n\n$$\n\\sqrt{d_k}\n$$",
  });
  await render(first);
  // Markdown and its nested math renderer load in separate React commits.
  await act(async () => vi.dynamicImportSettled());
  await act(async () => vi.dynamicImportSettled());
  const bubble = document.querySelector("[data-selection-translation]")!;
  expect(
    bubble.querySelector(".markdown-math:not(.display) .katex"),
  ).not.toBeNull();
  expect(bubble.querySelector(".katex-display")).not.toBeNull();
  const range = document.createRange();
  range.selectNodeContents(bubble);
  const copy = texText(range);
  expect(copy).toContain("$d_k$");
  expect(copy).toContain("$$\\sqrt{d_k}$$");
  await act(async () => bubble.dispatchEvent(new Event("scroll")));
  expect(close).not.toHaveBeenCalled();
});
