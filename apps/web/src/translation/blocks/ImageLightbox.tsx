import { useCallback, useEffect, useRef, useState } from "react";
import { Maximize, Minus, Plus, X } from "lucide-react";
import { Button } from "@neoread/ui/components/button";
import {
  Dialog,
  DialogContent,
  DialogTitle,
} from "@neoread/ui/components/dialog";
import { watchResolution, type ImageRenderer } from "../block-images";

export type PreviewImage = {
  id: string;
  src: string;
  alt: string;
  ratio: number;
  render?: ImageRenderer;
  trigger: HTMLButtonElement;
};

const fit = { scale: 1, x: 0, y: 0 };
const min = 0.5;
const max = 5;

// Offsets are fractions of the fitted image, so resizing preserves the
// point in the middle of the viewport. Keep the center over the image.
function bound(value: number, scale: number) {
  return Math.max(-scale / 2, Math.min(scale / 2, value));
}

function zoom(view: typeof fit, target: number, x = 0, y = 0) {
  const scale = Math.max(min, Math.min(max, target));
  const factor = scale / view.scale;
  return {
    scale,
    x: bound(x + (view.x - x) * factor, scale),
    y: bound(y + (view.y - y) * factor, scale),
  };
}

function anchor(
  stage: HTMLElement,
  point: { clientX: number; clientY: number },
  ratio: number,
) {
  const rect = stage.getBoundingClientRect();
  const width = Math.min(rect.width, rect.height * ratio);
  return {
    x: width ? (point.clientX - rect.left - rect.width / 2) / width : 0,
    y: width
      ? ((point.clientY - rect.top - rect.height / 2) * ratio) / width
      : 0,
  };
}

function useSharpImage(
  { id, src, render }: PreviewImage,
  width: number,
  dpr: number,
) {
  const [sharp, setSharp] = useState<string>();
  const pixels = Math.min(4096, Math.ceil(width * dpr));
  useEffect(() => {
    if (!render || !pixels) return;
    let release: (() => void) | undefined;
    const timer = setTimeout(() => {
      release = render(id, pixels, (url) => {
        if (url) setSharp(url);
      });
    }, 100);
    return () => {
      clearTimeout(timer);
      release?.();
    };
  }, [id, pixels, render]);
  return sharp ?? src;
}

export function ImageLightbox({
  image,
  onClose,
}: {
  image: PreviewImage;
  onClose: () => void;
}) {
  const { ratio } = image;
  const [view, setView] = useState(fit);
  const [width, setWidth] = useState(0);
  const [dpr, setDpr] = useState(window.devicePixelRatio || 1);
  const src = useSharpImage(image, width * view.scale, dpr);
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  const step = (delta: number) => setView((v) => zoom(v, v.scale + delta));
  const reset = () => setView(fit);

  const stage = useCallback(
    (node: HTMLDivElement | null) => {
      if (!node) return;
      const resize = () =>
        setWidth(Math.min(node.clientWidth, node.clientHeight * ratio));
      const observer = new ResizeObserver(resize);
      observer.observe(node);
      resize();
      const unwatch = watchResolution(() =>
        setDpr(window.devicePixelRatio || 1),
      );
      const wheel = (event: WheelEvent) => {
        event.preventDefault();
        event.stopPropagation();
        const { x, y } = anchor(node, event, ratio);
        const unit =
          event.deltaMode === 1
            ? 16
            : event.deltaMode === 2
              ? node.clientHeight
              : 1;
        const factor = Math.exp(-event.deltaY * unit * 0.002);
        setView((v) => zoom(v, v.scale * factor, x, y));
      };
      node.addEventListener("wheel", wheel, { passive: false });
      return () => {
        node.removeEventListener("wheel", wheel);
        observer.disconnect();
        unwatch();
      };
    },
    [ratio],
  );

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        className="image-lightbox"
        showCloseButton={false}
        aria-describedby={undefined}
        finalFocus={() => image.trigger}
        onClick={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
        onKeyDown={(event) => {
          event.stopPropagation();
          switch (event.key) {
            case "+":
            case "=":
              step(0.25);
              break;
            case "-":
              step(-0.25);
              break;
            case "0":
              reset();
              break;
            case "Escape":
              onClose();
              break;
            default:
              return;
          }
          event.preventDefault();
        }}
      >
        <DialogTitle className="sr-only">插图预览</DialogTitle>
        <Button
          variant="ghost"
          size="icon"
          aria-label="关闭预览"
          onClick={onClose}
        >
          <X />
        </Button>
        <div
          className="image-lightbox-stage"
          ref={stage}
          onClick={(event) => {
            if (event.target === event.currentTarget) onClose();
          }}
          onDoubleClick={(event) => {
            if (view.scale > 1) return reset();
            const { x, y } = anchor(event.currentTarget, event, ratio);
            setView(zoom(view, 2, x, y));
          }}
        >
          <img
            src={src}
            alt={image.alt}
            draggable={false}
            data-zoomed={view.scale > 1 || undefined}
            style={{
              width,
              height: width / ratio,
              transform: `translate(${view.x * 100}%, ${view.y * 100}%) scale(${view.scale})`,
            }}
            onPointerDown={(event) => {
              if (view.scale <= 1 || event.button !== 0) return;
              event.currentTarget.setPointerCapture(event.pointerId);
              drag.current = {
                id: event.pointerId,
                x: event.clientX,
                y: event.clientY,
              };
            }}
            onPointerMove={(event) => {
              const start = drag.current;
              if (!start || start.id !== event.pointerId) return;
              const dx = (event.clientX - start.x) / width;
              const dy = ((event.clientY - start.y) * ratio) / width;
              start.x = event.clientX;
              start.y = event.clientY;
              setView((v) => ({
                scale: v.scale,
                x: bound(v.x + dx, v.scale),
                y: bound(v.y + dy, v.scale),
              }));
            }}
            onLostPointerCapture={() => {
              drag.current = null;
            }}
          />
        </div>
        <div
          className="image-lightbox-tools"
          role="group"
          aria-label="图片缩放"
        >
          <Button
            variant="ghost"
            size="icon"
            aria-label="缩小图片"
            disabled={view.scale <= min}
            onClick={() => step(-0.25)}
          >
            <Minus />
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="w-16 tabular-nums"
            title="重置缩放"
            onClick={reset}
          >
            <span aria-live="polite">{Math.round(view.scale * 100)}%</span>
          </Button>
          <Button
            variant="ghost"
            size="icon"
            aria-label="放大图片"
            disabled={view.scale >= max}
            onClick={() => step(0.25)}
          >
            <Plus />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            aria-label="适应窗口"
            title="适应窗口"
            onClick={reset}
          >
            <Maximize />
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
