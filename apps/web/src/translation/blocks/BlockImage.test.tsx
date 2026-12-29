// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { blockImageLayout, type ImageRenderer } from "../block-images";
import { BlockImage } from "./BlockImage";
import { ImageLightbox, type PreviewImage } from "./ImageLightbox";

let host: HTMLElement;
let root: Root;
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const stage = () =>
  dialog()!.querySelector<HTMLElement>(".image-lightbox-stage")!;
const preview = () => stage().querySelector("img")!;
const button = (label: string) =>
  dialog()!.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const percent = () => dialog()!.querySelector("[aria-live]")!.textContent;
const trigger = () => host.querySelector("button")!;

function Reader({ render }: { render?: ImageRenderer }) {
  const [image, show] = useState<PreviewImage>();
  return (
    <>
      <BlockImage
        id="figure"
        src="figure.png"
        alt="图 1"
        render={render}
        style={
          blockImageLayout({ x: 0, y: 0, width: 0.4, height: 0.1 }, 0.5).style
        }
        onPreview={show}
      />
      {image && <ImageLightbox image={image} onClose={() => show(undefined)} />}
    </>
  );
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(
    function (this: Element) {
      return this.matches(".image-lightbox-stage") ? 800 : 320;
    },
  );
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(600);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(20, 50, 800, 600),
  );
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function open(render?: ImageRenderer) {
  await act(async () => root.render(<Reader render={render} />));
  const image = host.querySelector("img")!;
  expect(trigger().disabled).toBe(true);
  const layout = trigger().style;
  expect(parseFloat(layout.width)).toBeCloseTo(53.33333);
  expect(parseFloat(layout.aspectRatio)).toBeCloseTo(2);
  await act(async () => {
    image.dispatchEvent(new Event("load"));
  });
  expect(trigger().disabled).toBe(false);
  trigger().focus();
  await act(async () => image.click());
  expect(dialog()).toBeTruthy();
  expect(preview().style.width).toBe("800px");
  expect(preview().style.height).toBe("400px");
}

async function key(key: string) {
  await act(async () => {
    dialog()!.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
    );
  });
}

it.each(["Escape", "backdrop", "close"])(
  "opens the original crop and returns focus after %s",
  async (how) => {
    await open();
    expect(preview().getAttribute("src")).toBe("figure.png");
    expect(preview().alt).toBe("图 1");
    expect(percent()).toBe("100%");
    await act(async () => preview().click());
    expect(dialog()).toBeTruthy();
    if (how === "Escape") await key("Escape");
    else
      await act(async () =>
        (how === "backdrop" ? stage() : button("关闭预览")).click(),
      );
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(trigger());
  },
);

it("keeps the cursor over the same image point and clamps wheel zoom", async () => {
  await open();
  const wheel = async (deltaY: number) => {
    const event = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      deltaY,
      clientX: 620,
      clientY: 250,
    });
    await act(async () => {
      preview().dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
  };
  await wheel(-Math.log(2) / 0.002);
  expect(percent()).toBe("200%");
  expect(preview().style.transform).toBe("translate(-25%, 25%) scale(2)");
  await wheel(-5000);
  expect(percent()).toBe("500%");
  expect(button("放大图片").disabled).toBe(true);
  await wheel(5000);
  expect(percent()).toBe("50%");
  expect(button("缩小图片").disabled).toBe(true);
});

it("toggles fit on double click and keeps captured drags within the image", async () => {
  await open();
  const img = preview();
  img.setPointerCapture = vi.fn();
  const mouse = async (type: string, clientX: number, clientY: number) => {
    await act(async () => {
      img.dispatchEvent(
        new MouseEvent(type, { bubbles: true, clientX, clientY }),
      );
    });
  };
  await mouse("pointerdown", 420, 350);
  expect(img.setPointerCapture).not.toHaveBeenCalled();
  await mouse("dblclick", 420, 350);
  expect(percent()).toBe("200%");
  await mouse("pointerdown", 420, 350);
  expect(img.setPointerCapture).toHaveBeenCalledOnce();
  await mouse("pointermove", 500, 310);
  expect(img.style.transform).toBe("translate(10%, -10%) scale(2)");
  await mouse("pointermove", 9000, -9000);
  expect(img.style.transform).toBe("translate(100%, -100%) scale(2)");
  await mouse("lostpointercapture", 9000, -9000);
  await mouse("pointermove", 420, 350);
  expect(img.style.transform).toBe("translate(100%, -100%) scale(2)");
  await mouse("dblclick", 420, 350);
  expect(img.style.transform).toBe("translate(0%, 0%) scale(1)");
});

it("isolates reader shortcuts and supports keyboard and toolbar controls", async () => {
  await open();
  const reader = vi.fn();
  document.addEventListener("keydown", reader);
  try {
    await key("PageDown");
    await key("+");
    await key("=");
    expect(percent()).toBe("150%");
    await key("-");
    expect(percent()).toBe("125%");
    await key("0");
    expect(percent()).toBe("100%");
    expect(reader).not.toHaveBeenCalled();
  } finally {
    document.removeEventListener("keydown", reader);
  }
  await act(async () => button("放大图片").click());
  expect(percent()).toBe("125%");
  await act(async () => button("适应窗口").click());
  await act(async () => button("缩小图片").click());
  expect(percent()).toBe("75%");
  await act(async () =>
    dialog()!.querySelector<HTMLElement>("[title=重置缩放]")!.click(),
  );
  expect(percent()).toBe("100%");
});

it("debounces DPR renders, keeps the last sharp crop and releases subscriptions", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("devicePixelRatio", 2);
  const release = vi.fn();
  const render = vi.fn<ImageRenderer>((_, width, receive) => {
    receive(width === 4096 ? undefined : "blob:" + width);
    return () => release(width);
  });
  await open(render);
  expect(preview().src).toBe("blob:640");
  const settle = () =>
    act(async () => {
      vi.advanceTimersByTime(150);
    });
  await settle();
  expect(render).toHaveBeenLastCalledWith("figure", 1600, expect.any(Function));
  expect(preview().src).toBe("blob:1600");
  for (let i = 0; i < 10; i++) await key("+");
  expect(release).toHaveBeenCalledWith(1600);
  await settle();
  expect(render).toHaveBeenCalledTimes(3);
  expect(render).toHaveBeenLastCalledWith("figure", 4096, expect.any(Function));
  expect(preview().src).toBe("blob:1600");
  await key("Escape");
  expect(release).toHaveBeenCalledWith(4096);
  expect(release).not.toHaveBeenCalledWith(640);
  await act(async () => trigger().click());
  await act(async () => root.render(null));
  await settle();
  expect(render).toHaveBeenCalledTimes(3);
  expect(release).toHaveBeenCalledWith(640);
});
