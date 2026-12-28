// The reader owns the row map. Standalone range operations on a detached
// fragment build one local lookup for the duration of that operation.
const readers = new WeakMap<HTMLElement, SentenceDOM>();
export function sentenceDOM(host: HTMLElement) {
  const mounted = readers.get(host);
  if (mounted) return mounted;
  const dom = new SentenceDOM();
  dom.indexRoots(host);
  return dom;
}

type Side = "source" | "target";
interface Body {
  source?: HTMLElement;
  target?: HTMLElement;
  nodes: Map<string, HTMLElement>;
  ranges: Map<string, Range[]>;
}
export class SentenceDOM {
  private bodies = new Map<string, Body>();
  constructor(private rows?: ReadonlyMap<string, HTMLElement>) {}
  mount(host: HTMLElement) {
    readers.set(host, this);
    return () => {
      readers.delete(host);
    };
  }
  invalidate(id: string) {
    this.bodies.delete(id);
  }
  private body(id: string) {
    if (!this.bodies.has(id)) {
      const row = this.rows?.get(id);
      if (row) this.indexRoots(row);
    }
    return this.entry(id);
  }
  private entry(id: string) {
    let body = this.bodies.get(id);
    if (!body)
      this.bodies.set(id, (body = { nodes: new Map(), ranges: new Map() }));
    return body;
  }
  indexRoots(parent: HTMLElement) {
    for (const root of parent.querySelectorAll<HTMLElement>(
      "[data-reflow-source],[data-translation-block]",
    )) {
      const side = root.hasAttribute("data-reflow-source")
        ? "source"
        : "target";
      const id = root.dataset.reflowSource ?? root.dataset.translationBlock!;
      const body = this.entry(id);
      body[side] = root;
      const attr = side === "source" ? "data-source-sentence" : "data-sentence";
      for (const node of root.querySelectorAll<HTMLElement>("[" + attr + "]"))
        body.nodes.set(side + ":" + node.getAttribute(attr), node);
    }
  }
  source(id: string) {
    return this.body(id).source;
  }
  target(id: string) {
    return this.body(id).target;
  }
  ranges(id: string, side: Side, index?: number) {
    const body = this.body(id);
    const key = side + ":" + index;
    const cached = body.ranges.get(key);
    if (cached) return cached;
    const root = index === undefined ? body[side] : body.nodes.get(key);
    const ranges: Range[] = [];
    if (root) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let node: Node | null;
      while ((node = walker.nextNode())) {
        if (!node.textContent?.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        ranges.push(range);
      }
    }
    body.ranges.set(key, ranges);
    return ranges;
  }
}
