import { useLayoutEffect, useRef, useState } from "react";
import {
  watchResolution,
  type BlockImageStyle,
  type ImageRenderer,
} from "../block-images";

export function BlockImage({
  src,
  alt,
  render,
  id,
  style,
}: {
  src: string;
  alt: string;
  render?: ImageRenderer;
  id: string;
  style: BlockImageStyle;
}) {
  const ref = useRef<HTMLImageElement>(null);
  const [sharp, setSharp] = useState<string>();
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
  return (
    <img
      className="translation-image"
      ref={ref}
      src={render ? sharp : src}
      style={{
        ...style,
        visibility: render && !sharp ? "hidden" : undefined,
      }}
      alt={alt}
      decoding="async"
    />
  );
}
