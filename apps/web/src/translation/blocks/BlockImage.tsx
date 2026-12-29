import { useLayoutEffect, useRef, useState } from "react";
import {
  watchResolution,
  type BlockImageStyle,
  type ImageRenderer,
} from "../block-images";
import type { PreviewImage } from "./ImageLightbox";

export function BlockImage({
  src,
  alt,
  render,
  id,
  style,
  onPreview,
}: {
  src: string;
  alt: string;
  render?: ImageRenderer;
  id: string;
  style: BlockImageStyle;
  onPreview?: (image: PreviewImage) => void;
}) {
  const ref = useRef<HTMLImageElement>(null);
  const [sharp, setSharp] = useState<string>();
  const [loaded, setLoaded] = useState(false);
  useLayoutEffect(() => {
    const image = ref.current;
    if (!render || !image) return;
    let width = 0;
    let release: (() => void) | undefined;
    const draw = () => {
      const pixels = Math.ceil(
        image.clientWidth * (window.devicePixelRatio || 1),
      );
      if (!pixels || pixels === width) return;
      width = pixels;
      const previous = release;
      release = render(id, pixels, (url) => {
        if (!url) width = 0;
        setSharp((previous) => url ?? previous ?? src);
      });
      previous?.();
    };
    const unwatch = watchResolution(draw);
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.at(-1)?.isIntersecting) draw();
      },
      { root: image.closest(".translation-document"), rootMargin: "100% 0px" },
    );
    observer.observe(image);
    const resize =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(draw)
        : undefined;
    resize?.observe(image);
    draw();
    return () => {
      unwatch();
      release?.();
      observer.disconnect();
      resize?.disconnect();
    };
  }, [id, render, src]);
  const shown = render ? sharp : src;
  const layout = {
    ...style,
    visibility: !shown ? ("hidden" as const) : undefined,
  };
  const image = (
    <img
      className={onPreview ? undefined : "translation-image"}
      ref={ref}
      src={shown}
      style={onPreview ? undefined : layout}
      alt={alt}
      decoding="async"
      onLoad={onPreview ? () => setLoaded(true) : undefined}
      onError={onPreview ? () => setLoaded(false) : undefined}
    />
  );
  if (!onPreview) return image;
  return (
    <button
      type="button"
      className="translation-image"
      style={layout}
      disabled={!loaded}
      aria-haspopup="dialog"
      aria-label={`放大查看 ${alt}`}
      onClick={(event) => {
        event.stopPropagation();
        if (shown)
          onPreview({
            id,
            src: shown,
            alt,
            render,
            ratio: style.aspectRatio,
            trigger: event.currentTarget,
          });
      }}
    >
      {image}
    </button>
  );
}
