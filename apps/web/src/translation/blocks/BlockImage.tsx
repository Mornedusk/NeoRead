import { useLayoutEffect, useRef, useState } from "react";
import type { ImageRenderer } from "../block-images";

export function BlockImage({
  src,
  alt,
  render,
  id,
  ratio,
}: {
  src: string;
  alt: string;
  render?: ImageRenderer;
  id: string;
  ratio: number;
}) {
  const ref = useRef<HTMLImageElement>(null);
  const [sharp, setSharp] = useState<string>();
  useLayoutEffect(() => {
    const image = ref.current;
    if (!render || !image) return;
    let width = 0,
      live = true;
    const draw = () => {
      const pixels = Math.ceil(
        image.clientWidth * (window.devicePixelRatio || 1),
      );
      if (!pixels || pixels <= width) return;
      width = pixels;
      const cached = render.peek?.(id, width);
      if (cached) setSharp(cached);
      render(id, width).then(
        (url) => {
          if (live && pixels === width) setSharp(url);
        },
        () => {
          if (live && pixels === width) setSharp(src);
        },
      );
    };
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
      live = false;
      observer.disconnect();
      resize?.disconnect();
      render.release?.(id);
    };
  }, [id, render, src]);
  return (
    <img
      className="translation-image"
      ref={ref}
      src={render ? sharp : src}
      style={{
        aspectRatio: ratio,
        width: "100%",
        visibility: render && !sharp ? "hidden" : undefined,
      }}
      alt={alt}
      decoding="async"
    />
  );
}
