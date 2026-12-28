import { appIPC } from "./ipc-source";
import { afterEach, expect, it, vi } from "vitest";
import {
  clipboard,
  nativeImage,
  type IpcMainInvokeEvent,
  type WebContents,
} from "electron";
import { writeClipboardImage, writeClipboardText } from "./clipboard";
vi.mock("electron", () => ({
  clipboard: { writeText: vi.fn(), write: vi.fn() },
  ClipboardItem: class {
    constructor(readonly items: Record<string, unknown>) {}
  },
  nativeImage: {
    createFromBuffer: vi.fn((data: Buffer) => ({
      isEmpty: () => data.length === 0,
    })),
  },
}));
afterEach(() => vi.clearAllMocks());
function sender(url = "http://127.0.0.1:1234/") {
  const frame = { url };
  const contents = { mainFrame: frame } as WebContents;
  const event = { sender: contents, senderFrame: frame } as IpcMainInvokeEvent;
  const window = {
    webContents: contents,
    isDestroyed: () => false,
  } as Electron.BrowserWindow;
  const source = appIPC(window, "http://127.0.0.1:1234");
  return {
    window,
    event,
    writeText: source.invoke(writeClipboardText),
    writeImage: source.invoke(writeClipboardImage),
  };
}
it("writes exact text from the app main frame", () => {
  const { writeText, event } = sender();
  writeText(event, "回答\n**原文**");
  expect(clipboard.writeText).toHaveBeenCalledWith("回答\n**原文**");
});
it.each([
  "other-window",
  "child-frame",
  "external-origin",
  "destroyed-window",
  "non-text",
])("rejects %s clipboard requests", (scenario) => {
  const { window, writeText, event } = sender(
    scenario === "external-origin" ? "https://example.com" : undefined,
  );
  const request = {
    ...event,
    sender: scenario === "other-window" ? ({} as WebContents) : event.sender,
    senderFrame:
      scenario === "child-frame"
        ? ({ url: "http://127.0.0.1:1234/" } as NonNullable<
            IpcMainInvokeEvent["senderFrame"]
          >)
        : event.senderFrame,
  };
  if (scenario === "destroyed-window") window.isDestroyed = () => true;
  expect(() =>
    writeText(request, scenario === "non-text" ? {} : "text"),
  ).toThrow();
  expect(clipboard.writeText).not.toHaveBeenCalled();
});
it("writes a figure image with its caption from the app main frame", () => {
  const { writeImage, event } = sender();
  writeImage(event, new Uint8Array([137, 80, 78, 71]), "图 1");
  expect(nativeImage.createFromBuffer).toHaveBeenCalledWith(
    Buffer.from([137, 80, 78, 71]),
  );
  const [[item]] = vi.mocked(clipboard.write).mock.calls[0];
  expect(item).toMatchObject({
    items: { "image/png": expect.any(Blob), "text/plain": "图 1" },
  });
});
it.each([
  ["external origin", "https://example.com", new Uint8Array([1]), ""],
  ["non-binary data", undefined, "png", ""],
  ["undecodable data", undefined, new Uint8Array(), ""],
  ["non-text caption", undefined, new Uint8Array([1]), {}],
])("rejects image requests with %s", (_, url, data, text) => {
  const { writeImage, event } = sender(url);
  expect(() => writeImage(event, data, text)).toThrow();
  expect(clipboard.write).not.toHaveBeenCalled();
});
