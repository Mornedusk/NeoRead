import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent } from "electron";

// Frame access can throw if navigation or shutdown wins the delivery race.
export function appIPC(window: BrowserWindow, origin: string) {
  function accepts(event: IpcMainEvent | IpcMainInvokeEvent) {
    try {
      if (window.isDestroyed() || event.sender !== window.webContents)
        return false;
      const frame = event.senderFrame;
      return (
        !!frame &&
        frame === event.sender.mainFrame &&
        !frame.detached &&
        new URL(frame.url).origin === origin
      );
    } catch {
      return false;
    }
  }

  return {
    invoke<Args extends unknown[], T>(handler: (...args: Args) => T) {
      return (event: IpcMainInvokeEvent, ...args: Args) => {
        if (!accepts(event)) throw new Error("Invalid sender");
        return handler(...args);
      };
    },
    listen<Args extends unknown[]>(handler: (...args: Args) => void) {
      return (event: IpcMainEvent, ...args: Args) => {
        if (accepts(event)) handler(...args);
      };
    },
  };
}
