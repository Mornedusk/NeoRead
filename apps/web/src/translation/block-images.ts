import type { PDFBlock } from "@neoread/core";
export function blockRatio(bounds?: PDFBlock["bounds"], pageRatio = 1) {
  return bounds?.height && bounds.width
    ? (pageRatio * bounds.width) / bounds.height
    : 1;
}
type Render = (id: string, signal: AbortSignal, width: number) => Promise<Blob>;
export type ImageRenderer = ((id: string, width: number) => Promise<string>) & {
  peek?: (id: string, width: number) => string | undefined;
  release?: (id: string) => void;
};
type Entry = {
  width: number;
  result: Promise<string>;
  image?: HTMLImageElement;
  url?: string;
  controller: AbortController;
  pixels: number;
};
export function blockImageCache(render: Render) {
  const entries = new Map<string, Entry>();
  const waiting = new Set<() => void>();
  let busy = 0,
    pixels = 0;
  function discard(id: string) {
    const entry = entries.get(id);
    if (!entry) return;
    entries.delete(id);
    entry.controller.abort();
    pixels -= entry.pixels;
    if (entry.url) URL.revokeObjectURL(entry.url);
  }
  async function draw(id: string, entry: Entry) {
    const { signal } = entry.controller;
    if (busy >= 2)
      await new Promise<void>((resolve, reject) => {
        waiting.add(resolve);
        signal.addEventListener(
          "abort",
          () => {
            waiting.delete(resolve);
            reject(signal.reason);
          },
          { once: true },
        );
      });
    signal.throwIfAborted();
    busy++;
    try {
      const blob = await render(id, signal, entry.width);
      signal.throwIfAborted();
      const url = (entry.url = URL.createObjectURL(blob));
      if (typeof Image !== "undefined" && Image.prototype.decode) {
        const image = (entry.image = new Image());
        image.src = url;
        await image.decode();
        signal.throwIfAborted();
        entry.pixels = image.naturalWidth * image.naturalHeight;
        pixels += entry.pixels;
      }
      for (const [key, item] of entries) {
        if (entries.size <= 64 && pixels <= 24_000_000) break;
        if (key !== id && item.url) discard(key);
      }
      return url;
    } finally {
      busy--;
      const next = waiting.values().next().value;
      if (next) {
        waiting.delete(next);
        next();
      }
    }
  }
  const url: ImageRenderer = (id, width) => {
    width = Math.ceil(width / 256) * 256;
    const existing = entries.get(id);
    if (existing && existing.width >= width) {
      entries.delete(id);
      entries.set(id, existing);
      return existing.result;
    }
    discard(id);
    const entry: Entry = {
      width,
      controller: new AbortController(),
      pixels: 0,
      result: Promise.resolve(""),
    };
    entries.set(id, entry);
    entry.result = draw(id, entry).catch((error) => {
      if (entries.get(id) === entry) discard(id);
      throw error;
    });
    return entry.result;
  };
  url.peek = (id, width) => {
    const entry = entries.get(id);
    return entry && entry.width >= width && entry.pixels
      ? entry.url
      : undefined;
  };
  url.release = (id) => {
    if (!entries.get(id)?.url) discard(id);
  };
  return {
    url,
    dispose() {
      for (const id of entries.keys()) discard(id);
    },
  };
}
