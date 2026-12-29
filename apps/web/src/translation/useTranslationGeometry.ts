import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  PDFReadingAnchor,
  ReaderTheme,
  ReaderAdapter,
} from "@neoread/core";
import { firstRowBelow } from "../readers/pdf-reading";
import { VirtualRows, estimateRow } from "./virtual-rows";
import type { useReadingSession } from "./useReadingSession";
import type { useTranslationContent } from "./useTranslationContent";
import { useStableHandlers } from "./useStableHandlers";

type Destination = {
  anchor: PDFReadingAnchor;
  sentence?: number;
  center?: boolean;
};
export function useTranslationGeometry(
  {
    pane,
    rowNodes,
    targetNode,
    state,
    focusedBlock,
    pressedBlock,
    translationMotion,
  }: ReturnType<typeof useReadingSession>,
  { visibleBlocks: blocks, error }: ReturnType<typeof useTranslationContent>,
  paneMode: "source" | "parallel" | "translation",
  reflow: boolean,
  theme: ReaderTheme,
  engine?: ReaderAdapter,
) {
  const track = useRef<HTMLDivElement>(null);
  // This pane owns its resize anchor even while the PDF owns shared progress.
  const local = useRef<PDFReadingAnchor | undefined>(undefined);
  const reestimate = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const [width, setWidth] = useState(800);
  const font =
    16 *
    (state.current.sourceOnly
      ? theme.fontSize
      : (theme.translationFontSize ?? 1));
  const columns = reflow && !state.current.sourceOnly ? 2 : 1;
  const ids = useMemo(() => new Map(blocks.map((b, i) => [b.id, i])), [blocks]);
  const rows = useMemo(
    () =>
      new VirtualRows(
        paneMode === "source"
          ? []
          : blocks.map((b) =>
              estimateRow(
                b,
                width,
                font,
                theme.lineHeight,
                columns,
                b.image ? engine?.pageAspectRatio?.(b.page) : undefined,
              ),
            ),
      ),
    [blocks, width, font, theme.lineHeight, columns, paneMode, engine],
  );
  const destination = useRef<Destination | undefined>(undefined);
  const viewport = useRef({ top: 0, height: 900, origin: 0 });
  const [range, setRange] = useState(() => rows.window(0, 900));
  const observed = useRef(new Set<HTMLElement>());
  const observer = useRef<ResizeObserver | undefined>(undefined);
  const metrics = useMemo(
    () => new Map<string, { margin: number; height: number }>(),
    [rows],
  );
  function box(id: string) {
    const metric = metrics.get(id),
      i = ids.get(id);
    if (!metric || i === undefined) return;
    return {
      top: viewport.current.origin + rows.top(i) + metric.margin,
      height: metric.height,
    };
  }
  // At the top the first line owns the viewport. Elsewhere only a measured
  // row can supply a center anchor. Explicit destinations use align() directly.
  function measuredCenter(host: HTMLElement) {
    if (host.scrollTop <= 0) return;
    const v = viewport.current;
    const anchor = anchorAt(host.scrollTop + v.height / 2 - v.origin);
    return anchor && metrics.has(anchor.blockId) ? anchor : undefined;
  }
  function position() {
    const host = pane.current,
      d = destination.current;
    if (!host || !d) return;
    const i = ids.get(d.anchor.blockId);
    if (i === undefined || i >= rows.length) return;
    const node = targetNode(d.anchor.blockId);
    const view = host.getBoundingClientRect();
    const cached =
      d.sentence === undefined && !d.center ? box(d.anchor.blockId) : undefined;
    const rect = cached
      ? undefined
      : (d.sentence === undefined
          ? node
          : (node?.querySelector<HTMLElement>(
              '[data-sentence="' + d.sentence + '"]',
            ) ?? node)
        )?.getBoundingClientRect();
    const height = cached?.height || rect?.height || rows.height(i);
    const top =
      cached?.top ??
      (rect?.height
        ? rect.top - view.top + host.scrollTop
        : viewport.current.origin + rows.top(i));
    const offset = d.center
      ? Math.max(0, (view.height - height) / 2)
      : view.height / 2 -
        (d.sentence === undefined ? height * d.anchor.fraction : 0);
    return {
      top: top - offset,
      left:
        host.scrollLeft +
        (d.center && rect
          ? rect.left - view.left + (rect.width - host.clientWidth) / 2
          : 0),
    };
  }
  const { refresh, align, resize } = useStableHandlers({
    refresh() {
      const host = pane.current;
      if (!host) return;
      const v = viewport.current;
      const top = host.scrollTop - v.origin;
      const next = rows.window(top, v.height, top - v.top);
      v.top = top;
      if (metrics.size) local.current = measuredCenter(host);
      if (next.start !== range.start || next.end !== range.end) setRange(next);
    },
    align() {
      if (translationMotion.current) return;
      const host = pane.current;
      const target = position();
      if (!host || !target) return;
      if (Math.abs(host.scrollTop - target.top) > 0.5)
        host.scrollTop = target.top;
      refresh();
    },
    resize(entries: ResizeObserverEntry[]) {
      const host = pane.current,
        body = track.current;
      if (!host || !body) return;
      const view = host.getBoundingClientRect();
      const origin =
        body.getBoundingClientRect().top - view.top + host.scrollTop;
      const v = viewport.current;
      // Keep the previous measured anchor across a width reestimate until
      // the new rows arrive, even when the host is observed first.
      const before = metrics.size ? measuredCenter(host) : local.current;
      const changes: [number, number][] = [];
      for (const entry of entries) {
        if (entry.target === host) {
          const w = Math.round(entry.contentRect.width);
          clearTimeout(reestimate.current);
          if (w > 0 && w !== width)
            reestimate.current = setTimeout(() => setWidth(w), 120);
          continue;
        }
        const el = entry.target as HTMLElement;
        const i = ids.get(el.dataset.virtualRow!);
        if (i === undefined || !observed.current.has(el)) continue;
        const section = el.firstElementChild as HTMLElement;
        metrics.set(blocks[i].id, {
          margin: section.offsetTop,
          height: section.offsetHeight || entry.contentRect.height,
        });
        changes.push([
          i,
          entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height,
        ]);
      }
      rows.measure(changes, -1);
      v.height = view.height || v.height;
      v.origin = origin;
      // Commit the new scroll extent and positions before Chromium clamps scrollTop.
      body.style.height = rows.top(rows.length) + "px";
      for (const el of observed.current) {
        const i = ids.get(el.dataset.virtualRow!);
        if (i === undefined) continue;
        const offset = rows.top(i) + "px";
        if (el.style.top !== offset) el.style.top = offset;
      }
      if (destination.current) align();
      else {
        if (before) restoreLocal(host, before);
        refresh();
      }
    },
  });
  useLayoutEffect(() => {
    const host = pane.current,
      body = track.current;
    if (!host || !body) return;
    const view = host.getBoundingClientRect();
    const v = viewport.current;
    v.origin = body.getBoundingClientRect().top - view.top + host.scrollTop;
    v.height = view.height || 900;
    const ro = (observer.current = new ResizeObserver(resize));
    ro.observe(host);
    if (!destination.current && local.current)
      restoreLocal(host, local.current);
    refresh();
    return () => {
      clearTimeout(reestimate.current);
      observed.current.clear();
      ro.disconnect();
      observer.current = undefined;
    };
  }, [rows, error]);
  useLayoutEffect(() => {
    const ro = observer.current;
    if (!ro) return;
    for (const el of observed.current)
      if (!el.isConnected) {
        ro.unobserve(el);
        observed.current.delete(el);
      }
    let mountedTarget = false;
    for (const node of rowNodes.current.values()) {
      const el = node.parentElement!;
      if (observed.current.has(el)) continue;
      if (el.dataset.virtualRow === destination.current?.anchor.blockId)
        mountedTarget = true;
      observed.current.add(el);
      ro.observe(el, { box: "border-box" });
    }
    if (mountedTarget) align();
  });
  const indexes = new Set<number>();
  for (let i = range.start; i < Math.min(range.end, rows.length); i++)
    indexes.add(i);
  const keep = (id?: string) => {
    const i = id && ids.get(id);
    if (typeof i === "number" && i < rows.length) indexes.add(i);
  };
  keep(destination.current?.anchor.blockId);
  keep(focusedBlock);
  keep(pressedBlock.current?.id);
  const selection =
    typeof window !== "undefined" ? window.getSelection() : null;
  for (const node of [
    selection?.anchorNode,
    selection?.focusNode,
    typeof document !== "undefined" ? document.activeElement : null,
  ]) {
    if (!node) continue;
    const el = node instanceof Element ? node : node.parentElement;
    keep(el?.closest<HTMLElement>("[data-reader-row]")?.dataset.readerRow);
  }
  const ordered = [...indexes].sort((a, b) => a - b);
  function restoreLocal(host: HTMLElement, anchor: PDFReadingAnchor) {
    const i = ids.get(anchor.blockId);
    if (i === undefined || i >= rows.length) return;
    const metric = metrics.get(anchor.blockId),
      v = viewport.current;
    const target =
      v.origin +
      rows.top(i) +
      (metric?.margin ?? 0) +
      (metric?.height || rows.height(i)) * anchor.fraction -
      v.height / 2;
    if (Math.abs(target - host.scrollTop) > 0.5) host.scrollTop = target;
  }
  function capture(host: HTMLElement) {
    const v = viewport.current;
    if (!metrics.size) {
      // A user can scroll before the first observer delivery. Probe only mounted rows.
      const view = host.getBoundingClientRect();
      const match = firstRowBelow(ordered, view.top + view.height / 2, (i) =>
        targetNode(blocks[i].id)?.getBoundingClientRect(),
      );
      if (match)
        return {
          blockId: blocks[ordered[match.index]].id,
          fraction: Math.max(
            0,
            Math.min(
              1,
              (view.top + view.height / 2 - match.rect.top) /
                (match.rect.height || 1),
            ),
          ),
        };
    }
    return anchorAt(host.scrollTop + v.height / 2 - v.origin);
  }
  function anchorAt(y: number) {
    const i = rows.at(y);
    if (i < 0) return;
    const metric = metrics.get(blocks[i].id);
    return {
      blockId: blocks[i].id,
      fraction: Math.min(
        1,
        Math.max(
          0,
          (y - rows.top(i) - (metric?.margin ?? 0)) /
            (metric?.height || rows.height(i)),
        ),
      ),
    };
  }
  return {
    position,
    track,
    height: rows.top(rows.length),
    items: ordered.map((i) => ({
      block: blocks[i],
      top: rows.top(i),
      overscan:
        rows.top(i + 1) < viewport.current.top ||
        rows.top(i) > viewport.current.top + viewport.current.height,
    })),
    refresh,
    capture,
    align,
    has: (id: string) => ids.has(id),
    lock: (d?: Destination) => {
      destination.current = d;
    },
  };
}
