import { blockAsset } from "../block-content";
import { reducedMotion } from "../motion";
import { animatePDFScroll } from "./pdf-scroll";
import { PDFSentenceLayer } from "./pdf-sentence-layer";
import { NavigationToken } from "./navigation-token";
import type { PDFPageProxy } from "../pdfjs";
import type { PDFViewer } from "../pdfjs-viewer";
import { isPDFPageDecoration } from "@neoread/core";
import type {
  PDFBlock,
  PDFReadingAnchor,
  ReaderEvents,
  PDFLocation,
  PDFPassage,
  TranslationBlock,
} from "@neoread/core";
import { firstRowBelow, ScrollGeometry } from "./pdf-reading";

// Top center is stable across zoom levels and remains visible for tall blocks.
function blockPoint(node: HTMLElement, block: PDFBlock, view: DOMRect) {
  const box = node.getBoundingClientRect();
  return {
    x:
      box.left -
      view.left +
      (block.bounds.x + block.bounds.width / 2) * box.width,
    y: box.top - view.top + block.bounds.y * box.height,
    height: block.bounds.height * box.height,
  };
}

export class PDFReadingNavigation {
  readonly geometry = new ScrollGeometry();
  private moving = false;
  private disposed = false;
  private frame = 0;
  private token?: NavigationToken;
  private settleFocus?: () => void;
  private sentences: PDFSentenceLayer;
  get isNavigating() {
    return this.moving;
  }
  constructor(
    private host: HTMLElement,
    private viewer: PDFViewer,
    private page: (n: number) => Promise<PDFPageProxy>,
    private blocks: () => PDFBlock[],
    private events: ReaderEvents,
    private onFocus: (blockId: string | null) => void = () => {},
    /** Called once a motion ends, to capture the view's reading anchor. */
    private onSettled: () => void = () => {},
  ) {
    this.sentences = new PDFSentenceLayer(
      (page) => this.blockIndex().byPage.get(page) ?? [],
      (id) => this.blockIndex().byId.get(id),
      (n) => this.pageNode(n),
    );
    host.addEventListener("pointerdown", this.interrupt);
    host.addEventListener("scroll", this.scrolled, { passive: true });
    host.addEventListener("wheel", this.interrupt, { passive: true });
  }
  private interrupt = () => {
    this.token?.cancel();
  };
  begin(token = new NavigationToken()) {
    if (this.disposed) token.cancel();
    if (token.cancelled || this.token === token) return token;
    this.interrupt();
    this.token = token;
    token.onCancel(() => {
      this.token = undefined;
      cancelAnimationFrame(this.frame);
      this.settleFocus?.();
      this.moving = false;
      this.onFocus(null);
    });
    return token;
  }
  private async moveTo(left: number, top: number, token: NavigationToken) {
    this.moving = true;
    try {
      await animatePDFScroll(
        this.host,
        left,
        top,
        () => token.cancelled,
        () => {},
      );
    } finally {
      if (!token.cancelled) {
        this.moving = false;
        this.scrolled();
        this.onSettled();
      }
    }
  }
  async goTo(
    page: number,
    point?: { x: number; y: number },
    token = this.begin(),
  ) {
    const node = this.pageNode(page);
    if (!node || token.cancelled) return false;
    this.onFocus(null);
    const r = node.getBoundingClientRect(),
      v = this.host.getBoundingClientRect();
    await this.moveTo(
      this.host.scrollLeft + r.left - v.left + (point?.x ?? 0) * r.width,
      this.host.scrollTop + r.top - v.top + (point?.y ?? 0) * r.height - 24,
      token,
    );
    return !token.cancelled;
  }
  /**
   * Scrolls at once with the zoom kept, as Zotero's navigateToPosition does
   * for annotations: the area's top lands just above the view center.
   * Horizontally the view stays put while the area is fully in it; otherwise
   * the area is centered, or its left edge shown when wider than the view.
   */
  jumpTo(
    page: number,
    area: { x: number; y: number; right?: number },
    token = this.begin(),
  ) {
    const node = this.pageNode(page);
    if (!node || token.cancelled) return false;
    this.onFocus(null);
    const r = node.getBoundingClientRect(),
      v = this.host.getBoundingClientRect();
    const origin = this.host.scrollLeft + r.left - v.left;
    const left = origin + area.x * r.width,
      right = origin + (area.right ?? area.x) * r.width,
      y = this.host.scrollTop + r.top - v.top + area.y * r.height;
    const width = this.host.clientWidth;
    // The browser keeps both offsets within the scrollable range.
    if (left < this.host.scrollLeft || right > this.host.scrollLeft + width)
      this.host.scrollLeft =
        right - left <= width - 20 ? (left + right) / 2 - width / 2 : left - 10;
    this.host.scrollTop = y - this.host.clientHeight / 2 - 5;
    this.scrolled();
    this.onSettled();
    return true;
  }
  private pageNode(n: number) {
    return this.viewer.getPageView(n - 1)?.div as HTMLElement | undefined;
  }
  private held = false;
  /**
   * Withholds reading-position reports while a zoom gesture rescales the pages
   * under the view; releasing sends the position it ends on.
   */
  holdAnchor(held: boolean) {
    this.held = held;
    if (!held) this.scrolled();
  }
  private scrolled = () => {
    cancelAnimationFrame(this.frame);
    this.frame = requestAnimationFrame(() => {
      if (this.disposed || this.moving || this.held) return;
      const anchor = this.anchor();
      if (anchor) this.events.readingAnchor?.(anchor);
    });
  };
  // The parser replaces its block array on each update. Index only document
  // order, never pixel positions: zoom, resize and page rendering move boxes.
  private index?: {
    blocks: PDFBlock[];
    byId: Map<string, PDFBlock>;
    byPage: Map<number, PDFBlock[]>;
    pages: [number, PDFBlock[]][];
  };
  private blockIndex() {
    const blocks = this.blocks();
    if (this.index?.blocks === blocks) return this.index;
    const byId = new Map<string, PDFBlock>();
    const byPage = new Map<number, PDFBlock[]>();
    const pages = new Map<number, PDFBlock[]>();
    for (const block of blocks) {
      byId.set(block.id, block);
      if (isPDFPageDecoration(block)) continue;
      const page = block.page;
      const candidates = byPage.get(page);
      if (candidates) candidates.push(block);
      else byPage.set(page, [block]);
      if (!block.image && !block.text.trim()) continue;
      const anchors = pages.get(page);
      if (anchors) anchors.push(block);
      else pages.set(page, [block]);
    }
    return (this.index = {
      blocks,
      byId,
      byPage,
      pages: [...pages].sort(([a], [b]) => a - b),
    });
  }
  anchor(): PDFReadingAnchor | undefined {
    const viewport = this.geometry.read(this.host),
      y = viewport.top + viewport.height * 0.5,
      x = viewport.left + viewport.width / 2;
    let best: PDFBlock | undefined,
      distance = Infinity,
      fraction = 0;
    // PDF.js lays out page placeholders vertically, even before painting.
    // Seek the first visible page, then measure each visible page just once.
    const { pages } = this.blockIndex();
    const first = firstRowBelow(pages, viewport.top, ([page]) =>
      viewport.rect(this.pageNode(page)),
    );
    if (!first) return;
    for (let i = first.index; i < pages.length; i++) {
      const [number, blocks] = pages[i];
      const r =
        i === first.index ? first.rect : viewport.rect(this.pageNode(number));
      if (!r || r.top > viewport.top + viewport.height) break;
      for (const b of blocks) {
        const bx = r.left + b.bounds.x * r.width,
          by = r.top + b.bounds.y * r.height,
          bw = b.bounds.width * r.width,
          bh = b.bounds.height * r.height;
        const d =
          Math.max(bx - x, x - bx - bw, 0) * 2 +
          Math.max(by - y, y - by - bh, 0);
        if (d < distance) {
          distance = d;
          best = b;
          fraction = Math.max(0, Math.min(1, (y - by) / (bh || 1)));
        }
      }
    }
    return best ? { blockId: best.id, fraction } : undefined;
  }
  stop() {
    this.interrupt();
    if (!this.host.classList.contains("pdf-block-reading")) return;
    const page = this.pageNode(this.viewer.currentPageNumber);
    const before = page?.getBoundingClientRect();
    this.host.classList.remove("pdf-block-reading");
    this.geometry.invalidate();
    if (page && before) {
      const after = page.getBoundingClientRect();
      this.host.scrollLeft += after.left - before.left;
      this.host.scrollTop += after.top - before.top;
    }
  }
  cancelMotion() {
    this.interrupt();
  }
  resizeViewport() {
    this.cancelMotion();
    if (this.host.classList.contains("pdf-block-reading")) this.updateInsets();
  }
  private updateInsets() {
    this.host.style.setProperty(
      "--reading-inset-x",
      `${this.host.clientWidth / 2}px`,
    );
    this.host.style.setProperty(
      "--reading-inset-y",
      `${this.host.clientHeight / 2}px`,
    );
    this.host.classList.add("pdf-block-reading");
    this.geometry.invalidate();
  }
  async focusBlock(
    id: string,
    layout: "source" | "parallel" = "source",
    token = this.begin(),
  ) {
    const block = this.blockIndex().byId.get(id);
    if (
      !block ||
      isPDFPageDecoration(block) ||
      (!block.image && !block.text.trim()) ||
      token.cancelled
    )
      return false;
    this.moving = true;
    try {
      const page = await this.page(block.page);
      if (token.cancelled) return false;
      const node = this.pageNode(block.page);
      const element = this.viewer.viewer;
      if (
        !(element instanceof HTMLElement) ||
        !node ||
        !this.host.clientWidth ||
        !this.host.clientHeight
      )
        return false;
      const scale = this.focusScale(page, block, layout);
      await this.moveBlock(element, node, block, scale, token);
      if (token.cancelled) return false;
      const anchor = this.anchor();
      if (anchor) this.events.readingAnchor?.(anchor);
      return true;
    } finally {
      if (!token.cancelled) {
        this.moving = false;
        this.onFocus(null);
        this.onSettled();
      }
    }
  }
  private focusScale(
    page: PDFPageProxy,
    block: PDFBlock,
    layout: "source" | "parallel",
  ) {
    // PDF viewport dimensions are points; PDF.js displays them at 96 / 72 CSS pixels.
    // Read the current panel width after any asynchronous page load, on every click.
    const viewport = page.getViewport({ scale: 1 });
    const cssWidth = viewport.width * (96 / 72) * block.bounds.width;
    const cssHeight = viewport.height * (96 / 72) * block.bounds.height;
    const widthScale = (this.host.clientWidth - 32) / cssWidth;
    const heightScale = blockAsset(block)
      ? (this.host.clientHeight - 32) / cssHeight
      : Infinity;
    const fitScale = Math.floor(Math.min(widthScale, heightScale) * 100) / 100;
    const maxScale = layout === "source" ? 1.5 : 2;
    const scale = Math.min(maxScale, Math.max(0.1, fitScale));
    const initialScale = this.viewer.currentScale;
    const fitsCurrentScale =
      cssWidth * initialScale <= this.host.clientWidth - 8 &&
      (!blockAsset(block) ||
        cssHeight * initialScale <= this.host.clientHeight - 8);
    // Within 5% of the target zoom, keep the current scale: a PDF.js resize
    // re-renders every visible page, which flashes blur for no visible gain.
    const panOnly =
      initialScale > 0 &&
      Math.abs(scale - initialScale) <= initialScale * 0.05 + 1e-9 &&
      fitsCurrentScale;
    const target = panOnly ? initialScale : scale;
    return { initialScale, target, panOnly };
  }
  private moveBlock(
    element: HTMLElement,
    node: HTMLElement,
    block: PDFBlock,
    {
      initialScale,
      target,
      panOnly,
    }: ReturnType<PDFReadingNavigation["focusScale"]>,
    token: NavigationToken,
  ) {
    const view = this.host.getBoundingClientRect();
    const from = blockPoint(node, block, view);
    // Lay out the target zoom before the motion starts. PDF.js then renders
    // the sharper pages while the motion runs, and the motion scales the new
    // canvas down instead of blowing up the old one, so the text stays
    // crisp. Committing the zoom afterwards serialized the render behind the
    // motion and, with its drawing delay, kept the stretched canvas longer.
    if (Math.abs(target - initialScale) > 1e-9)
      this.viewer.updateScale({ scaleFactor: target / initialScale });
    this.updateInsets();
    this.onFocus(block.id);
    const start = blockPoint(node, block, view);
    // Pan at the current zoom using native scroll so the pages stay sharp.
    if (panOnly) {
      return animatePDFScroll(
        this.host,
        this.host.scrollLeft + start.x - this.host.clientWidth / 2,
        this.host.scrollTop +
          start.y -
          Math.max(0, (this.host.clientHeight - start.height) / 2),
        () => token.cancelled,
        () => {},
      );
    }
    return this.animateZoom(
      element,
      () => blockPoint(node, block, view),
      view,
      from,
      start,
      initialScale / target,
    );
  }
  private animateZoom(
    element: HTMLElement,
    measure: () => ReturnType<typeof blockPoint>,
    view: DOMRect,
    from: ReturnType<typeof blockPoint>,
    start: ReturnType<typeof blockPoint>,
    shrink: number,
  ) {
    const originalTransform = element.style.transform;
    const originalOrigin = element.style.transformOrigin;
    const originalWillChange = element.style.willChange;
    const reduced = reducedMotion();
    // The layout is already at the target zoom; undo it with a CSS scale so
    // the first frame matches the old view, then grow it back to 1.
    const elementRect = element.getBoundingClientRect();
    const width = this.host.clientWidth,
      height = this.host.clientHeight;
    const originX = start.x + view.left - elementRect.left,
      originY = start.y + view.top - elementRect.top;
    let started: number | undefined;
    let ease = 0;
    let animationFrame = 0;
    let finishMotion!: () => void;
    const promise = new Promise<void>((resolve) => {
      finishMotion = resolve;
    });
    const settle = () => {
      this.settleFocus = undefined;
      cancelAnimationFrame(animationFrame);
      // Where the motion shows the block, including its final frame or the
      // frame input interrupted. Dropping the transform must leave the block
      // there: reading it again from the layout would jump.
      const shown = ease > 0 ? measure() : undefined;
      element.style.transform = originalTransform;
      element.style.transformOrigin = originalOrigin;
      element.style.willChange = originalWillChange;
      // Intermediate frames only transform the finished pages.
      if (shown) {
        const current = measure();
        // Recenter against a resized panel, otherwise preserve the shown frame.
        const resized =
          this.host.clientWidth !== width || this.host.clientHeight !== height;
        this.host.scrollLeft +=
          current.x - (resized ? this.host.clientWidth / 2 : shown.x);
        this.host.scrollTop +=
          current.y -
          (resized
            ? Math.max(0, (this.host.clientHeight - current.height) / 2)
            : shown.y);
      }
      finishMotion();
    };
    this.settleFocus = settle;
    element.style.transformOrigin = `${originX}px ${originY}px`;
    element.style.willChange = "transform";
    const frame = (now: number) => {
      started ??= now;
      const progress = reduced ? 1 : Math.min(1, (now - started) / 240);
      ease = 1 - (1 - progress) ** 3;
      const scale = shrink + (1 - shrink) * ease;
      // Follow the live panel size: the commit keeps the block where the
      // last frame shows it, so a resize mid-motion must already be in it.
      const targetX = this.host.clientWidth / 2;
      const targetY = Math.max(
        0,
        (this.host.clientHeight - start.height * scale) / 2,
      );
      // The transform origin is the block's own point, so a translate moves
      // it verbatim: start on the old screen position, end centered.
      const x = from.x + (targetX - from.x) * ease;
      const y = from.y + (targetY - from.y) * ease;
      element.style.transform = `translate(${x - start.x}px, ${y - start.y}px) scale(${scale})`;
      if (progress === 1) {
        settle();
        return;
      }
      animationFrame = requestAnimationFrame(frame);
    };
    animationFrame = requestAnimationFrame(frame);
    return promise;
  }
  async follow(
    anchor: PDFReadingAnchor,
    smooth = false,
    token?: NavigationToken,
  ) {
    const block = this.blockIndex().byId.get(anchor.blockId);
    if (this.disposed || !block || isPDFPageDecoration(block)) return;
    if (token?.cancelled) return;
    if (!token) this.interrupt();
    const node = this.pageNode(block.page);
    if (!node) return;
    const v = this.geometry.read(this.host),
      r = v.rect(node);
    if (!r) return;
    let left = v.left;
    const x = r.left + block.bounds.x * r.width;
    if (x > v.left + v.width || x + block.bounds.width * r.width < v.left)
      left = x - 16;
    const top =
      r.top +
      (block.bounds.y + anchor.fraction * block.bounds.height) * r.height -
      v.clientHeight * 0.5;
    // Continuous following is already paced by the driver. Starting a new
    // easing animation every frame leaves the follower stuck on its first tick.
    if (smooth) await this.moveTo(left, top, token ?? this.begin());
    else {
      if (left !== v.left) this.host.scrollLeft = left;
      this.host.scrollTop = top;
    }
  }
  async focusPassages(
    passages: PDFPassage[],
    scroll = false,
    token = scroll ? this.begin() : undefined,
  ) {
    if (this.disposed || token?.cancelled) return;
    this.sentences.select(passages);
    const first = passages[0];
    if (!scroll || !first) return;
    const block = this.blockIndex().byId.get(first.blockId);
    if (!block) return;
    const node = this.pageNode(block.page);
    const top = node
      ? this.sentences.domSentenceBoxes(
          node,
          block,
          first.sources,
          first.sourceOffset,
        )[0]?.y
      : undefined;
    // An unrendered sentence can still scroll to its paragraph. It must never
    // use that paragraph's bounds as the visible sentence highlight.
    await this.follow(
      {
        blockId: block.id,
        fraction: Math.max(
          0,
          Math.min(
            1,
            ((top ?? block.bounds.y) - block.bounds.y) /
              (block.bounds.height || 1),
          ),
        ),
      },
      true,
      token,
    );
    if (!token?.cancelled) this.sentences.repaint();
  }
  sentenceRanges(passages: PDFPassage[]) {
    return this.sentences.sentenceRanges(passages);
  }
  matchSentences(location: PDFLocation, translations: TranslationBlock[]) {
    return this.sentences.matchSentences(location, translations);
  }
  repaint() {
    this.sentences.repaint();
  }
  destroy() {
    this.stop();
    this.geometry.disconnect();
    this.disposed = true;
    this.sentences.destroy();
    cancelAnimationFrame(this.frame);
    this.host.removeEventListener("pointerdown", this.interrupt);
    this.host.removeEventListener("scroll", this.scrolled);
    this.host.removeEventListener("wheel", this.interrupt);
  }
}
