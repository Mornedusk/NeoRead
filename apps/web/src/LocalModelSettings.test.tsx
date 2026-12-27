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
it("selects a mirror and an offline model, restores defaults and cancels downloads", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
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
    await act(async () => root.render(<LocalModelSettings open />));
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
