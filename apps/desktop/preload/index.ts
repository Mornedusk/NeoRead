import { contextBridge, ipcRenderer } from "electron";
import { startupAppearanceFromHash } from "../startup-appearance";
import type { DesktopBridge, FlushResult } from "../bridge";
async function proxyRequest(channel: string, ...args: unknown[]) {
  try {
    return await ipcRenderer.invoke(channel, ...args);
  } catch (error) {
    // Electron wraps main-process errors with the IPC channel name. Keep
    // validation messages readable in the settings panel.
    throw new Error(
      (error as Error).message.replace(
        /^Error invoking remote method '[^']+': (?:Error: )?/,
        "",
      ),
    );
  }
}
function subscribe<T>(
  channel: string,
  take: string,
  callback: (value: T) => void,
) {
  const listener = (_event: unknown, value: T) => callback(value);
  ipcRenderer.on(channel, listener);
  void ipcRenderer
    .invoke(take)
    .then((pending: T[]) => pending.forEach(callback));
  return () => ipcRenderer.removeListener(channel, listener);
}
const bridge: DesktopBridge = {
  platform: process.platform,
  saveExportFile: (name, bytes) =>
    ipcRenderer.invoke("neoread:save-export-file", name, bytes),
  markdownPDF: (id, html) =>
    ipcRenderer.invoke("neoread:markdown-pdf", id, html),
  cancelMarkdownPDF: (id) =>
    ipcRenderer.invoke("neoread:cancel-markdown-pdf", id),
  startupAppearance: startupAppearanceFromHash(location.hash),
  exportDiagnostics: () => ipcRenderer.invoke("neoread:export-diagnostics"),
  recordDiagnostic: (event) =>
    ipcRenderer.send("neoread:diagnostic-event", event),
  diagnosticSettings: (settings) =>
    ipcRenderer.send("neoread:diagnostic-settings", settings),
  proxySettings: () => proxyRequest("neoread:proxy-settings"),
  saveProxySettings: (settings) =>
    proxyRequest("neoread:save-proxy-settings", settings),
  checkProxy: (settings) => proxyRequest("neoread:check-proxy", settings),
  restart: () => proxyRequest("neoread:restart"),
  libraryLocation: () => proxyRequest("neoread:library-location"),
  libraryWarning: () => proxyRequest("neoread:library-warning"),
  importLibrary: () => proxyRequest("neoread:import-library"),
  resetLibrary: () => proxyRequest("neoread:reset-library"),
  moveLibrary: () => proxyRequest("neoread:move-library"),
  commandLine: () => proxyRequest("neoread:command-line"),
  setCommandLine: (installed) =>
    proxyRequest("neoread:set-command-line", installed),
  writeClipboardText: (text) =>
    ipcRenderer.invoke("neoread:clipboard-write", text),
  writeClipboardImage: (data, text) =>
    ipcRenderer.invoke("neoread:clipboard-write-image", data, text),
  onBeforeClose: (callback) => {
    let active: number | undefined;
    const acknowledge = (_event: unknown, id: number) => {
      if (active === id) ipcRenderer.send("neoread:flush-ack", id);
    };
    const clear = () => {
      active = undefined;
      ipcRenderer.removeListener("neoread:flush-ping", acknowledge);
      ipcRenderer.removeListener("neoread:flush-cancel", cancel);
    };
    const cancel = (_event: unknown, id: number) => {
      if (active === id) clear();
    };
    const listener = async (event: unknown, id: number) => {
      // Respond on the renderer thread even while an asynchronous write is pending.
      active = id;
      ipcRenderer.on("neoread:flush-ping", acknowledge);
      ipcRenderer.on("neoread:flush-cancel", cancel);
      acknowledge(event, id);
      let result: FlushResult;
      try {
        const saved = await callback();
        result = {
          ok: true,
          noteSaveDiscarded: saved?.noteSaveDiscarded === true,
        };
      } catch (error) {
        result = {
          ok: false,
          error: String(error ?? "").trim() || "保存失败，请重试。",
        };
      }
      // A timed-out callback may settle while a later close is in progress.
      if (active !== id) return;
      clear();
      ipcRenderer.send("neoread:flushed", id, result);
    };
    ipcRenderer.on("neoread:flush", listener);
    return () => {
      clear();
      ipcRenderer.removeListener("neoread:flush", listener);
    };
  },
  setAppearance: (appearance, palettes) =>
    ipcRenderer.invoke("neoread:appearance", appearance, palettes),
  setDocumentTabActive: (active) =>
    ipcRenderer.invoke("neoread:document-tab-active", active),
  chooseHarnessFile: () => ipcRenderer.invoke("neoread:choose-harness-file"),
  chooseChatWorkDirectory: () =>
    ipcRenderer.invoke("neoread:choose-chat-work-directory"),
  importFiles: (folder = "") => ipcRenderer.invoke("neoread:import", folder),
  showDocumentFile: (id, type) =>
    ipcRenderer.invoke("neoread:document-file", id, type, "show"),
  openDocumentFile: (id, type) =>
    ipcRenderer.invoke("neoread:document-file", id, type, "open"),
  openExternal: (url) => ipcRenderer.invoke("neoread:open-external", url),
  onOpenLink: (callback) =>
    subscribe("neoread:open-link", "neoread:take-links", callback),
  onOpenFiles: (callback) =>
    subscribe("neoread:open-files", "neoread:take-opened-files", callback),
  onLibraryChanged: (callback) => {
    const listener = () => callback();
    ipcRenderer.on("neoread:library-changed", listener);
    return () =>
      ipcRenderer.removeListener("neoread:library-changed", listener);
  },
};
contextBridge.exposeInMainWorld("neoreadDesktop", bridge);
