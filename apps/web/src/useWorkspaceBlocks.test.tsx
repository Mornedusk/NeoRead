// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { Processing, PDFBlock } from "@neoread/core";
import { api } from "@neoread/api";
import { useWorkspaceBlocks } from "./useWorkspaceBlocks";
vi.mock("@neoread/api", () => ({ api: { blocks: vi.fn() } }));
it("aborts stale requests and folds inactive layout changes into one refresh", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div"),
    root = createRoot(host);
  const resolve: ((blocks: PDFBlock[]) => void)[] = [];
  const fetch = vi
    .mocked(api.blocks)
    .mockImplementation(() => new Promise((done) => resolve.push(done)));
  function View({ active, pages }: { active: boolean; pages: number }) {
    const blocks = useWorkspaceBlocks("doc", active, {
      bookLayout: { pagesDone: pages },
    } as Processing);
    return blocks[0]?.id;
  }
  const render = (active: boolean, pages: number) =>
    act(async () => root.render(<View active={active} pages={pages} />));
  await render(true, 1);
  await render(true, 2);
  expect(fetch.mock.calls[0][1]?.aborted).toBe(true);
  await render(false, 2);
  await render(false, 3);
  await render(false, 4);
  expect(fetch.mock.calls[1][1]?.aborted).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(2);
  await render(true, 4);
  await act(async () => resolve[2]([{ id: "latest" } as PDFBlock]));
  await act(async () => resolve[0]([{ id: "old" } as PDFBlock]));
  expect(host.textContent).toBe("latest");
  await render(false, 4);
  await render(true, 4);
  expect(fetch).toHaveBeenCalledTimes(3);
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});
