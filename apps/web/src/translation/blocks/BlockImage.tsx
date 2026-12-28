import { useEffect, useRef, useState } from "react";
import { whenImageSettles } from "../block-images";

/**
 * Layout crops are rasterized with the whole page, so figures look soft once
 * shown at full width. Load the local crop for its intrinsic dimensions, but
 * rasterize from vectors only as the image approaches the viewport.
 */
export function BlockImage({
  src,
  alt,
  render,
}: {
  src: string;
  alt: string;
  render?: (width: number) => Promise<string>;
}) {
  const [sharp, setSharp] = useState<{
    url: string;
    width: number;
    height: number;
  }>();
  const pending = useRef<(() => void) | null>(null);
  useEffect(
    () => () => {
      pending.current?.();
      pending.current = null;
    },
    [],
  );
  return (
    <img
      className="translation-image"
      src={sharp?.url ?? src}
      width={sharp?.width}
      style={sharp && { aspectRatio: sharp.width + " / " + sharp.height }}
      alt={alt}
      decoding="async"
      onLoad={(event) => {
        if (sharp || !render || pending.current) return;
        const image = event.currentTarget;
        const { naturalWidth: width, naturalHeight: height } = image;
        pending.current = whenImageSettles(image, () => {
          const pixels = Math.min(width, image.clientWidth || width);
          render(Math.ceil(pixels * (window.devicePixelRatio || 1)))
            .then((url) => {
              if (pending.current) setSharp({ url, width, height });
            })
            .catch(() => {});
        });
      }}
    />
  );
}
