import type { PDFBlock } from "@neoread/core";

// A typical PDF text area occupies three quarters of the page. Keep small
// crops legible without letting the minimum overflow a narrow reading pane.
export function blockImageLayout(bounds?: PDFBlock["bounds"], pageRatio = 1) {
  const fraction = Math.min(1, (bounds?.width || 1) / 0.75);
  const minimum = 160;
  const aspectRatio =
    bounds?.height && bounds.width
      ? (pageRatio * bounds.width) / bounds.height
      : 1;
  return {
    style: {
      width: `${fraction * 100}%`,
      minWidth: `min(100%, ${minimum}px)`,
      aspectRatio,
    },
    heightAt: (width: number) =>
      Math.min(width, Math.max(minimum, width * fraction)) / aspectRatio,
  };
}
export type BlockImageStyle = ReturnType<typeof blockImageLayout>["style"];

type Render = (id: string, signal: AbortSignal, width: number) => Promise<Blob>;

type Listener = (url: string | undefined) => void;
export type ImageRenderer = (
  id: string,
  width: number,
  receive: Listener,
) => () => void;
type Resource = {
  width: number;
  url: string;
  image?: HTMLImageElement;
  pixels: number;
};
type Entry = {
  id: string;
  subscribers: Map<
    symbol,
    { width: number; receive: Listener; delivered?: string }
  >;
  resource?: Resource;
  active?: AbortController;
};
export function blockImageCache(render: Render) {
  const entries = new Map<string, Entry>();
  const queue = new Set<Entry>();
  let busy = 0,
    pixels = 0;
  const demand = (entry: Entry) =>
    Math.max(0, ...Array.from(entry.subscribers.values(), (s) => s.width));
  function free(resource?: Resource) {
    if (!resource) return;
    pixels -= resource.pixels;
    URL.revokeObjectURL(resource.url);
  }
  function trim() {
    for (const [id, entry] of entries) {
      if (entries.size <= 64 && pixels <= 24_000_000) break;
      if (entry.subscribers.size) continue;
      entries.delete(id);
      free(entry.resource);
    }
  }
  function notify(entry: Entry, failed = false) {
    const resource = entry.resource;
    for (const subscriber of entry.subscribers.values()) {
      if (resource && resource.width >= subscriber.width) {
        if (subscriber.delivered === resource.url) continue;
        subscriber.delivered = resource.url;
        subscriber.receive(resource.url);
      } else if (failed) subscriber.receive(undefined);
    }
  }
  function pump() {
    while (busy < 2 && queue.size) {
      const entry = queue.values().next().value!;
      queue.delete(entry);
      const width = demand(entry);
      if (width <= (entry.resource?.width ?? 0)) {
        notify(entry);
        continue;
      }
      if (entry.active) continue;
      const controller = (entry.active = new AbortController());
      busy++;
      void draw(entry, width, controller.signal).finally(() => {
        busy--;
        entry.active = undefined;
        if (!controller.signal.aborted && demand(entry) > width)
          queue.add(entry);
        trim();
        pump();
      });
    }
  }
  async function draw(entry: Entry, width: number, signal: AbortSignal) {
    let pending: string | undefined;
    try {
      const blob = await render(entry.id, signal, width);
      signal.throwIfAborted();
      pending = URL.createObjectURL(blob);
      const image =
        typeof Image !== "undefined" && Image.prototype.decode
          ? new Image()
          : undefined;
      if (image) {
        image.src = pending;
        await image.decode();
        signal.throwIfAborted();
      }
      const resource = {
        width,
        url: pending,
        image,
        pixels: image ? image.naturalWidth * image.naturalHeight : 0,
      };
      pending = undefined;
      free(entry.resource);
      entry.resource = resource;
      pixels += resource.pixels;
      notify(entry);
    } catch {
      if (!signal.aborted && demand(entry) <= width) notify(entry, true);
    } finally {
      if (pending) URL.revokeObjectURL(pending);
    }
  }
  const subscribe: ImageRenderer = (id, width, receive) => {
    const entry: Entry = entries.get(id) ?? { id, subscribers: new Map() };
    entries.delete(id);
    entries.set(id, entry);
    const key = Symbol();
    width = Math.ceil(width / 256) * 256;
    entry.subscribers.set(key, { width, receive });
    if (entry.resource && entry.resource.width >= width) notify(entry);
    else {
      queue.add(entry);
      pump();
    }
    return () => {
      entry.subscribers.delete(key);
      if (entry.subscribers.size) {
        notify(entry);
        return;
      }
      queue.delete(entry);
      if (entry.active) {
        entry.active.abort();
        // A subsequent subscription must never join an aborted generation.
        if (entries.get(id) === entry) {
          entries.delete(id);
          if (entry.resource)
            entries.set(id, {
              id,
              resource: entry.resource,
              subscribers: new Map(),
            });
        }
      }
      trim();
    };
  };
  return {
    subscribe,
    dispose() {
      queue.clear();
      for (const entry of entries.values()) {
        entry.active?.abort();
        entry.subscribers.clear();
        free(entry.resource);
      }
      entries.clear();
    },
  };
}
const listeners = new Set<() => void>();
let media: MediaQueryList | undefined;
function listen() {
  media?.removeEventListener("change", changed);
  media = listeners.size
    ? window.matchMedia("(resolution: " + window.devicePixelRatio + "dppx)")
    : undefined;
  media?.addEventListener("change", changed);
}
function changed() {
  listen();
  for (const listener of listeners) listener();
}
export function watchResolution(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) listen();
  return () => {
    listeners.delete(listener);
    if (!listeners.size) listen();
  };
}
