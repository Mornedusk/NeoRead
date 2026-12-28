import { useLayoutEffect, useMemo, useRef } from "react";
import type { ReaderTheme } from "@neoread/core";
import { ScrollGeometry } from "../readers/pdf-reading";
import type { useReadingSession } from "./useReadingSession";
import type { useTranslationContent } from "./useTranslationContent";

export function useTranslationGeometry(
  {
    pane,
    targetNode,
  }: Pick<ReturnType<typeof useReadingSession>, "pane" | "targetNode">,
  translationContent: ReturnType<typeof useTranslationContent>,
  paneMode: "source" | "parallel" | "translation",
  reflow: boolean,
  theme: ReaderTheme,
) {
  const { visibleBlocks, byId, error } = translationContent;
  const geometry = useMemo(() => new ScrollGeometry(), []);
  useLayoutEffect(() => {
    const host = pane.current;
    if (!host) return;
    const rows = visibleBlocks.flatMap((block) => targetNode(block.id) ?? []);
    // Loading an embedded PDF font invalidates the entire Chromium document.
    // Only in parallel view, give the browser exact sizes for offscreen text.
    // Keep image rows live so late intrinsic dimensions always affect layout.
    const text = new Map<HTMLElement, HTMLElement>();
    if (paneMode === "parallel") {
      for (const row of rows) {
        if (row.dataset.blockKind === "image") continue;
        const body = row.querySelector<HTMLElement>(
          ":scope > .translation-body",
        );
        if (body) text.set(row, body);
      }
    }
    const unlock = () => {
      for (const body of text.values()) {
        body.style.contentVisibility = "";
        body.style.containIntrinsicBlockSize = "";
      }
    };
    geometry.observe(host, rows, {
      beforeResize: unlock,
      measured(boxes) {
        for (const [row, body] of text) {
          const height = boxes.get(row)?.height;
          if (
            !height ||
            (body.style.contentVisibility !== "auto" &&
              body.querySelector("img"))
          )
            continue;
          body.style.containIntrinsicBlockSize = height + "px";
          body.style.contentVisibility = "auto";
        }
      },
    });
    return () => {
      geometry.disconnect();
      unlock();
    };
  }, [visibleBlocks, paneMode, reflow, theme, geometry, pane, error]);
  // Streaming replaces individual translations. Release only that paragraph's
  // measured size before layout. ResizeObserver propagates a changed height
  // to every later offset, without tearing down the whole column.
  const previous = useRef(byId);
  useLayoutEffect(() => {
    const prior = previous.current;
    previous.current = byId;
    if (paneMode !== "parallel" || prior === byId) return;
    for (const block of visibleBlocks) {
      if (prior.get(block.id) === byId.get(block.id)) continue;
      const body = targetNode(block.id)?.querySelector<HTMLElement>(
        ":scope > .translation-body",
      );
      if (body) body.style.contentVisibility = "";
    }
  }, [byId, paneMode, visibleBlocks]);
  return geometry;
}
