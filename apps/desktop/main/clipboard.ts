import { clipboard, ClipboardItem, nativeImage } from "electron";

export function writeClipboardText(text: unknown) {
  if (typeof text !== "string") throw new Error("Invalid clipboard text");
  return clipboard.writeText(text);
}

// The renderer's async clipboard API is blocked by the permission handler,
// so figure copies go through here with the PNG bytes and an optional caption.
export function writeClipboardImage(data: unknown, text: unknown) {
  if (!(data instanceof Uint8Array) || typeof text !== "string")
    throw new Error("Invalid clipboard image");
  const png = Buffer.from(data);
  if (nativeImage.createFromBuffer(png).isEmpty())
    throw new Error("Invalid clipboard image");
  return clipboard.write([
    new ClipboardItem({
      "image/png": new Blob([png], { type: "image/png" }),
      ...(text && { "text/plain": text }),
    }),
  ]);
}
