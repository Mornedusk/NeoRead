// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { api, type LocalModels } from "@neoread/api";
import { LocalModelSettings } from "./LocalModelSettings";
vi.mock("@neoread/api", () => ({
  api: {
    localModels: vi.fn(),
    downloadLocalModel: vi.fn(),
    updateLocalModels: vi.fn(),
    chooseChatWorkDirectory: vi.fn(),
  },
}));
const layout: LocalModels["layout"] = {
  state: "ready",
  origin: "custom",
  path: "D:/layout.onnx",
  customPath: "D:/layout.onnx",
  downloadedBytes: 8,
  totalBytes: 8,
  error: "",
};
const data: LocalModels = {
  source: "modelscope",
  sources: ["modelscope", "huggingface", "hf-mirror"],
  layout,
  vision: {
    ...layout,
    state: "downloading",
    origin: "missing",
    path: "",
    customPath: "",
    downloadedBytes: 4,
  },
};
it("selects a mirror and an offline model, restores defaults and cancels downloads", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  vi.mocked(api.localModels).mockResolvedValue(data);
  vi.mocked(api.downloadLocalModel).mockResolvedValue(data);
  vi.mocked(api.updateLocalModels).mockResolvedValue(data);
  vi.mocked(api.chooseChatWorkDirectory).mockResolvedValue({
    directory: "D:/models",
  });
  const click = async (text: string) =>
    act(async () => {
      [...host.querySelectorAll("button")]
        .find((b) => b.textContent === text)!
        .click();
    });
  try {
    await act(async () => root.render(<LocalModelSettings open active />));
    expect(host.textContent).toContain("D:/layout.onnx");
    expect(host.textContent).toContain("下载中");
    const select = host.querySelector("select")!;
    await act(async () => {
      select.value = "hf-mirror";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(api.updateLocalModels).toHaveBeenCalledWith({ source: "hf-mirror" });
    await click("选择本地路径");
    expect(api.updateLocalModels).toHaveBeenCalledWith({
      id: "layout",
      customPath: "D:/models",
    });
    const native = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValue("D:/native");
    vi.stubGlobal("neoreadDesktop", { chooseChatWorkDirectory: native });
    vi.mocked(api.updateLocalModels).mockClear();
    await click("选择本地路径");
    expect(api.updateLocalModels).not.toHaveBeenCalled();
    await click("选择本地路径");
    expect(api.updateLocalModels).toHaveBeenCalledWith({
      id: "layout",
      customPath: "D:/native",
    });
    expect(api.chooseChatWorkDirectory).toHaveBeenCalledTimes(1);
    await click("恢复默认");
    expect(api.updateLocalModels).toHaveBeenCalledWith({
      id: "layout",
      customPath: "",
    });
    await click("取消下载");
    expect(api.downloadLocalModel).toHaveBeenCalledWith("vision", true);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    host.remove();
  }
});

it("pauses download polling without cancelling, keeps path drafts across tabs and ignores writes from a closed dialog", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  vi.clearAllMocks();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const render = async (active = true, open = true) =>
    act(async () =>
      root.render(<LocalModelSettings open={open} active={active} />),
    );
  const click = async (label: string) =>
    act(async () =>
      [...host.querySelectorAll("button")]
        .find((el) => el.textContent === label)!
        .click(),
    );
  const input = () =>
    host.querySelector<HTMLInputElement>('input[aria-label="本地路径"]')!;
  const read = vi.mocked(api.localModels);
  let finishRead!: (value: LocalModels) => void;
  let finishSave!: (value: LocalModels) => void;
  const ready = { ...data, vision: layout };
  const stale = { ...ready, layout: { ...layout, path: "D:/stale" } };
  read
    .mockResolvedValueOnce(data)
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishRead = resolve;
        }),
    )
    .mockResolvedValue(ready);
  vi.mocked(api.updateLocalModels).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishSave = resolve;
      }),
  );
  try {
    await render(false);
    expect(read).not.toHaveBeenCalled();
    await render();
    await click("输入路径");
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!.call(input(), "D:/pending");
      input().dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(read).toHaveBeenCalledTimes(2);
    await render(false);
    expect(read.mock.calls[1][0]?.aborted).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(read).toHaveBeenCalledTimes(2);
    expect(api.downloadLocalModel).not.toHaveBeenCalled();
    await render();
    await act(async () => finishRead(stale));
    expect(host.textContent).not.toContain("D:/stale");
    expect(input().value).toBe("D:/pending");
    expect(host.textContent).not.toContain("下载中");
    await render(false);
    await render();
    expect(read).toHaveBeenCalledTimes(4);
    await click("保存");
    expect(api.updateLocalModels).toHaveBeenCalledExactlyOnceWith({
      id: "layout",
      customPath: "D:/pending",
    });
    await render(false, false);
    await render();
    await act(async () => finishSave(stale));
    expect(input()).toBeNull();
    expect(host.textContent).not.toContain("D:/stale");
    expect(host.textContent).toContain(layout.path);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
