// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  Annotation,
  DocumentLocation,
  DocumentNavigation,
  TOCItem,
} from "@neoread/core";
const mocks = vi.hoisted(() => ({
  error: vi.fn(),
  load: vi.fn(),
  save: vi.fn(),
}));
vi.mock("./diagnostics", () => ({ reportDiagnostic: vi.fn() }));
import { reportDiagnostic } from "./diagnostics";
vi.mock("sonner", () => ({ toast: { error: mocks.error } }));
vi.mock("@neoread/api", () => ({
  api: {
    navigation: mocks.load,
    saveNavigation: mocks.save,
  },
}));
import { NavigationTree } from "./NavigationTree";
let root: Root, host: HTMLDivElement;
const go = vi.fn();
const removeBookmark = vi.fn();
const deleting = new Set<string>();
const outline: TOCItem[] = [
  {
    id: "a",
    label: "Parent",
    location: { type: "pdf", page: 1 },
    children: [
      {
        id: "b",
        label: "Child",
        location: { type: "pdf", page: 2 },
        children: [],
      },
    ],
  },
];
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.clearAllMocks();
  vi.stubGlobal("PointerEvent", MouseEvent);
  Object.defineProperty(Element.prototype, "getAnimations", {
    configurable: true,
    value: () => [],
  });
  mocks.load.mockResolvedValue({ revision: 0, entries: {} });
  mocks.save.mockImplementation(async (_id: string, n: DocumentNavigation) => ({
    ...n,
    revision: n.revision + 1,
  }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const render = (items = outline, documentId = "d") =>
  act(async () => {
    root.render(
      <NavigationTree
        documentId={documentId}
        outline={items}
        blocks={[]}
        deleting={deleting}
        onDeleteBookmark={removeBookmark}
        annotations={[]}
        go={go}
      />,
    );
  });
it("collapses without navigating and persists across remounts", async () => {
  await render();
  const toggle = host.querySelector<HTMLButtonElement>(
    '[aria-label="折叠 Parent"]',
  )!;
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  await act(async () => toggle.click());
  expect(go).not.toHaveBeenCalled();
  expect(mocks.save.mock.calls[0][1].entries.a.collapsed).toBe(true);
  expect(
    host
      .querySelector('[aria-label="展开 Parent"]')
      ?.getAttribute("aria-expanded"),
  ).toBe("false");
  mocks.load.mockResolvedValue({
    revision: 1,
    entries: { a: { collapsed: true } },
  });
  await act(async () => root.unmount());
  root = createRoot(host);
  await render();
  expect(host.querySelector('[aria-label="展开 Parent"]')).not.toBeNull();
  await act(async () =>
    host.querySelector<HTMLButtonElement>(".navigation-link")!.click(),
  );
  expect(go).toHaveBeenCalledWith({ type: "pdf", page: 1 });
});
it("toggles at once and keeps a second click made while saving", async () => {
  let finish: (() => void) | undefined;
  // The project's TypeScript lib predates Promise.withResolvers.
  mocks.save.mockImplementation(
    (_id: string, n: DocumentNavigation) =>
      new Promise<DocumentNavigation>((resolve) => {
        finish = () => resolve({ ...n, revision: n.revision + 1 });
      }),
  );
  await render();
  const toggle = () =>
    host.querySelector<HTMLButtonElement>(".navigation-toggle")!;
  await act(async () => toggle().click());
  // The branch closes before the save returns.
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
  await act(async () => toggle().click());
  expect(toggle().getAttribute("aria-expanded")).toBe("true");
  expect(mocks.save).toHaveBeenCalledTimes(1);
  await act(async () => finish!());
  // The reopened state follows with the revision the first save returned.
  expect(mocks.save).toHaveBeenCalledTimes(2);
  expect(mocks.save.mock.calls[1][1]).toMatchObject({
    revision: 1,
    entries: { a: { collapsed: false } },
  });
  await act(async () => finish!());
  expect(toggle().getAttribute("aria-expanded")).toBe("true");
});
it("renames with F2 and Enter without changing the document destination", async () => {
  await render();
  await act(async () =>
    host
      .querySelector(".navigation-row")!
      .dispatchEvent(
        new KeyboardEvent("keydown", { key: "F2", bubbles: true }),
      ),
  );
  const input = host.querySelector<HTMLInputElement>(
    'input[aria-label="目录名称"]',
  )!;
  expect(input).not.toBeNull();
  await act(async () => {
    input.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        isComposing: true,
        bubbles: true,
      }),
    );
    input.dispatchEvent(
      new CompositionEvent("compositionstart", { bubbles: true }),
    );
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    input.dispatchEvent(
      new CompositionEvent("compositionend", { bubbles: true }),
    );
  });
  expect(mocks.save).not.toHaveBeenCalled();
  expect(input.isConnected).toBe(true);
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!;
    setter.call(input, "Custom title");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () =>
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    ),
  );
  expect(mocks.save.mock.calls[0][1].entries.a.label).toBe("Custom title");
  expect(host.textContent).toContain("Custom title");
  expect(go).not.toHaveBeenCalled();
});
it("keeps the old title when a save fails", async () => {
  mocks.save.mockRejectedValue(new Error("保存失败"));
  await render();
  await act(async () =>
    host
      .querySelector<HTMLButtonElement>('[aria-label="折叠 Parent"]')!
      .click(),
  );
  expect(host.querySelector('[aria-label="折叠 Parent"]')).not.toBeNull();
  expect(mocks.load).toHaveBeenCalledTimes(2);
});
it("keeps inline rename open after choosing the context menu command", async () => {
  await render();
  await act(async () =>
    host.querySelector(".navigation-row")!.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        button: 2,
        clientX: 20,
        clientY: 20,
      }),
    ),
  );
  const menu = Array.from(
    document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((n) => n.textContent === "重命名")!;
  expect(menu).toBeTruthy();
  await act(async () => menu.click());
  const input = host.querySelector('input[aria-label="目录名称"]');
  expect(input).not.toBeNull();
  await act(async () => {
    await vi.waitFor(() => expect(document.activeElement).toBe(input));
  });
});
it("selects a range with Shift and deletes it in one persisted operation", async () => {
  await render();
  const links = host.querySelectorAll<HTMLButtonElement>(".navigation-link");
  await act(async () => links[0].click());
  go.mockClear();
  await act(async () =>
    links[1].dispatchEvent(
      new MouseEvent("click", { bubbles: true, shiftKey: true }),
    ),
  );
  expect(host.textContent).toContain("取消全选");
  expect(go).not.toHaveBeenCalled();
  await act(async () =>
    host
      .querySelector<HTMLButtonElement>('[aria-label="删除所选目录"]')!
      .click(),
  );
  expect(mocks.save).toHaveBeenCalledTimes(1);
  expect(mocks.save.mock.calls[0][1].entries).toEqual({
    a: { deleted: true },
    b: { deleted: true },
  });
  expect(host.querySelectorAll(".navigation-row")).toHaveLength(0);
  expect(host.textContent).toContain("暂无目录");
});
const chapters: TOCItem[] = [1, 2, 3, 4].map((page) => ({
  id: `c${page}`,
  label: `Chapter ${page}`,
  location: { type: "pdf", page },
  children: [],
}));
const rowOf = (label: string) =>
  host.querySelector<HTMLElement>(`[aria-label="目录：${label}"]`)!;
const drag = async (element: Element, type: string) => {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true });
  const transfer = {
    setData: vi.fn(),
    setDragImage: vi.fn(),
    effectAllowed: "",
    dropEffect: "",
  };
  Object.defineProperty(event, "dataTransfer", { value: transfer });
  await act(async () => element.dispatchEvent(event));
  return transfer;
};
const command = (label: string) =>
  act(async () =>
    rowOf(label)
      .querySelector(".navigation-link")!
      .dispatchEvent(new MouseEvent("click", { bubbles: true, metaKey: true })),
  );
it("drags checked entries together in one save and keeps the selection", async () => {
  await render(chapters);
  await command("Chapter 2");
  await command("Chapter 3");
  const transfer = await drag(rowOf("Chapter 3"), "dragstart");
  expect(transfer.setData).toHaveBeenCalledWith(
    "application/x-reader-navigation",
    "c2\nc3",
  );
  const [preview, x, y] = transfer.setDragImage.mock.calls[0];
  expect(preview.className).toBe("navigation-drag-stack");
  expect(preview.textContent).toBe("Chapter 32 项");
  expect([x, y]).toEqual([16, 16]);
  await drag(rowOf("Chapter 1"), "dragover");
  expect(rowOf("Chapter 1").classList).toContain("drop-valid");
  await drag(rowOf("Chapter 1"), "drop");
  expect(preview.isConnected).toBe(false);
  expect(mocks.save).toHaveBeenCalledTimes(1);
  expect(mocks.save.mock.calls[0][1].entries).toEqual({
    c2: { parentId: "c1" },
    c3: { parentId: "c1" },
  });
  expect(rowOf("Chapter 2").classList).toContain("multi-selected");
  expect(rowOf("Chapter 3").classList).toContain("multi-selected");
});
it("rejects a non-contiguous selection as a whole", async () => {
  await render(chapters);
  await command("Chapter 2");
  await command("Chapter 4");
  await drag(rowOf("Chapter 2"), "dragstart");
  const over = await drag(rowOf("Chapter 1"), "dragover");
  expect(over.dropEffect).toBe("none");
  expect(rowOf("Chapter 1").classList).toContain("drop-invalid");
  await drag(rowOf("Chapter 1"), "drop");
  expect(mocks.save).not.toHaveBeenCalled();
});
it("drags only an unchecked row while selecting", async () => {
  await render(chapters);
  await command("Chapter 3");
  const transfer = await drag(rowOf("Chapter 2"), "dragstart");
  expect(transfer.setDragImage).not.toHaveBeenCalled();
  await drag(rowOf("Chapter 1"), "drop");
  expect(mocks.save.mock.calls[0][1].entries).toEqual({
    c2: { parentId: "c1" },
  });
  expect(rowOf("Chapter 3").classList).toContain("multi-selected");
});
it("enters selection from the floating button and toggles with Command", async () => {
  await render();
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[aria-label="多选目录"]')!.click(),
  );
  const links = host.querySelectorAll<HTMLButtonElement>(".navigation-link");
  await act(async () => links[0].click());
  await act(async () =>
    links[1].dispatchEvent(
      new MouseEvent("click", { bubbles: true, metaKey: true }),
    ),
  );
  expect(host.textContent).toContain("取消全选");
  await act(async () =>
    links[0].dispatchEvent(
      new MouseEvent("click", { bubbles: true, metaKey: true }),
    ),
  );
  expect(
    host.querySelectorAll('.navigation-link[aria-pressed="true"]'),
  ).toHaveLength(1);
  expect(go).not.toHaveBeenCalled();
});
it("keeps selection and entries when deletion fails", async () => {
  mocks.save.mockRejectedValue(new Error("保存失败"));
  await render();
  await act(async () =>
    host
      .querySelector<HTMLButtonElement>(".navigation-link")!
      .dispatchEvent(new MouseEvent("click", { bubbles: true, metaKey: true })),
  );
  await act(async () =>
    host
      .querySelector<HTMLButtonElement>('[aria-label="删除所选目录"]')!
      .click(),
  );
  expect(host.querySelectorAll(".navigation-row")).toHaveLength(2);
  expect(
    host.querySelectorAll('.navigation-link[aria-pressed="true"]'),
  ).toHaveLength(1);
});
it("selects without adding row controls and clears selection with Escape", async () => {
  await render();
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[aria-label="多选目录"]')!.click(),
  );
  await act(async () =>
    host.querySelector<HTMLButtonElement>(".navigation-link")!.click(),
  );
  expect(
    host.querySelectorAll('.navigation-link[aria-pressed="true"]'),
  ).toHaveLength(1);
  expect(host.querySelector('[role="checkbox"]')).toBeNull();
  expect(host.querySelectorAll(".navigation-row.multi-selected")).toHaveLength(
    1,
  );
  await act(async () =>
    host
      .querySelector("nav")!
      .dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, key: "Escape" }),
      ),
  );
  expect(
    host
      .querySelector(".navigation-selection-actions")
      ?.getAttribute("aria-hidden"),
  ).toBe("true");
  expect(document.activeElement).toBe(
    host.querySelector('[aria-label="多选目录"]'),
  );
});
it("selects collapsed descendants with select all and can deselect all", async () => {
  mocks.load.mockResolvedValue({
    revision: 1,
    entries: { a: { collapsed: true } },
  });
  await render();
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[aria-label="多选目录"]')!.click(),
  );
  const button = (text: string) =>
    Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent === text,
    )!;
  await act(async () => button("全选").click());
  expect(host.textContent).toContain("取消全选");
  await act(async () => button("取消全选").click());
  expect(host.textContent).not.toContain("取消全选");
  expect(
    host.querySelector<HTMLButtonElement>('[aria-label="删除所选目录"]')!
      .disabled,
  ).toBe(true);
});

it("toggles all nested branches with one button, one save per click, without navigating", async () => {
  const nested: TOCItem[] = [
    {
      ...outline[0],
      children: [
        {
          ...outline[0].children[0],
          children: [
            {
              id: "c",
              label: "Leaf",
              location: { type: "pdf", page: 3 },
              children: [],
            },
          ],
        },
      ],
    },
  ];
  mocks.load.mockResolvedValue({
    revision: 0,
    entries: { b: { label: "Renamed" } },
  });
  await act(async () =>
    root.render(
      <NavigationTree
        documentId="d"
        outline={nested}
        blocks={[]}
        deleting={deleting}
        onDeleteBookmark={removeBookmark}
        annotations={[]}
        go={go}
      />,
    ),
  );
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[aria-label="全部折叠"]')!.click(),
  );
  expect(mocks.save).toHaveBeenCalledTimes(1);
  expect(mocks.save.mock.calls[0][1].entries).toEqual({
    a: { collapsed: true },
    b: { label: "Renamed", collapsed: true },
  });
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[aria-label="全部展开"]')!.click(),
  );
  expect(mocks.save).toHaveBeenCalledTimes(2);
  expect(mocks.save.mock.calls[1][1].entries).toEqual({
    a: { collapsed: false },
    b: { label: "Renamed", collapsed: false },
  });
  expect(host.querySelector('[aria-label="全部折叠"]')).not.toBeNull();
  expect(host.querySelector('[aria-label="全部展开"]')).toBeNull();
  expect(go).not.toHaveBeenCalled();
});

it("deletes only a personal PDF bookmark from its context menu", async () => {
  const location: Annotation["location"] = { type: "pdf", page: 2 };
  const bookmark: Annotation = {
    id: "mark",
    documentId: "d",
    kind: "bookmark",
    location,
    note: "My place",
    quote: "",
    color: "",
    createdAt: "",
  };
  // A built-in heading can look like a bookmark without owning an annotation.
  mocks.load.mockResolvedValue({
    revision: 0,
    entries: { original: { kind: "bookmark" } },
  });
  await act(async () =>
    root.render(
      <NavigationTree
        documentId="d"
        outline={[{ id: "original", label: "Chapter", location, children: [] }]}
        blocks={[]}
        annotations={[bookmark]}
        go={go}
        deleting={deleting}
        onDeleteBookmark={removeBookmark}
      />,
    ),
  );
  const openMenu = async (label: string) => {
    const row = host.querySelector('[aria-label="书签：' + label + '"]')!;
    await act(async () =>
      row.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          button: 2,
          clientX: 20,
          clientY: 20,
        }),
      ),
    );
  };
  const command = () =>
    [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (n) => n.textContent === "删除书签",
    );
  await openMenu("My place");
  expect(command()).toBeDefined();
  await act(async () => command()!.click());
  expect(removeBookmark).toHaveBeenCalledExactlyOnceWith("mark");
  expect(mocks.save).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(command()).toBeUndefined());
  await openMenu("Chapter");
  expect(document.querySelector('[role="menu"]')?.textContent).toContain(
    "转为目录项",
  );
  expect(command()).toBeUndefined();
  expect(go).not.toHaveBeenCalled();
});

const followOutline: TOCItem[] = [
  {
    id: "intro",
    label: "Intro",
    location: { type: "pdf", page: 1 },
    children: [],
  },
  {
    id: "methods",
    label: "Methods",
    location: { type: "pdf", page: 5 },
    children: [
      {
        id: "details",
        label: "Details",
        location: { type: "pdf", page: 7 },
        children: [],
      },
    ],
  },
  {
    id: "appendix",
    label: "Appendix",
    location: { type: "pdf", page: 20 },
    children: [],
  },
];
function followGeometry() {
  const positions: Record<string, [number, number]> = {
    Intro: [10, 30],
    Methods: [150, 180],
    Details: [220, 250],
    Appendix: [300, 330],
  };
  vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(
    function (this: Element) {
      return this.getAttribute("data-slot") === "scroll-area-viewport"
        ? 100
        : 0;
    },
  );
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      const scroll = host.querySelector<HTMLDivElement>(
        '[data-slot="scroll-area-viewport"]',
      );
      const isViewport = this === scroll;
      const label = this.getAttribute("aria-label")?.replace("目录：", "");
      const [top, bottom] = isViewport
        ? [100, 200]
        : (positions[label ?? ""] ?? [0, 0]).map(
            (x) => 100 + x - (scroll?.scrollTop ?? 0),
          );
      return {
        top,
        bottom,
        left: 0,
        right: 200,
        width: 200,
        height: bottom - top,
        x: 0,
        y: top,
        toJSON() {},
      };
    },
  );
  return () =>
    host.querySelector<HTMLDivElement>('[data-slot="scroll-area-viewport"]')!;
}
const follow = (
  location: DocumentLocation,
  visible = true,
  toc = followOutline,
) =>
  act(async () => {
    root.render(
      <NavigationTree
        documentId="d"
        outline={toc}
        blocks={[]}
        annotations={[]}
        go={go}
        deleting={deleting}
        onDeleteBookmark={removeBookmark}
        location={location}
        visible={visible}
      />,
    );
  });
it("reveals the current heading in both directions without changing the reading location", async () => {
  const scroll = followGeometry();
  await follow({ type: "pdf", page: 25 }, false);
  host.querySelector<HTMLElement>(".navigation-rows")!.style.padding =
    "8px 0 14px";
  await follow({ type: "pdf", page: 25 });
  expect(scroll().scrollTop).toBe(244);
  expect(
    host.querySelector(".navigation-row.selected .navigation-link")
      ?.textContent,
  ).toBe("Appendix20");
  await follow({ type: "pdf", page: 1 });
  expect(scroll().scrollTop).toBe(2);
  expect(go).not.toHaveBeenCalled();
});
it("leaves manual browsing alone within a section and follows again after reopening", async () => {
  const scroll = followGeometry();
  await follow({ type: "pdf", page: 8 });
  expect(scroll().scrollTop).toBe(150);
  scroll().scrollTop = 0;
  await follow({ type: "pdf", page: 9 });
  expect(scroll().scrollTop).toBe(0);
  await follow({ type: "pdf", page: 25 }, false);
  expect(scroll().scrollTop).toBe(0);
  await follow({ type: "pdf", page: 25 }, true);
  expect(scroll().scrollTop).toBe(230);
});
it("reveals a collapsed ancestor without expanding it or writing navigation edits", async () => {
  mocks.load.mockResolvedValue({
    revision: 1,
    entries: { methods: { collapsed: true } },
  });
  const scroll = followGeometry();
  await follow({ type: "pdf", page: 8 });
  expect(scroll().scrollTop).toBe(80);
  scroll().scrollTop = 0;
  await follow({ type: "pdf", page: 5 });
  expect(scroll().scrollTop).toBe(80);
  expect(
    host
      .querySelector('[aria-label="展开 Methods"]')
      ?.getAttribute("aria-expanded"),
  ).toBe("false");
  expect(mocks.save).not.toHaveBeenCalled();
  expect(go).not.toHaveBeenCalled();
});
it("waits for the pending outline edit before following a new chapter", async () => {
  const scroll = followGeometry();
  let finish!: (saved: DocumentNavigation) => void;
  mocks.save.mockReturnValue(
    new Promise<DocumentNavigation>((resolve) => {
      finish = resolve;
    }),
  );
  await follow({ type: "pdf", page: 1 });
  await act(async () =>
    host
      .querySelector<HTMLButtonElement>('[aria-label="折叠 Methods"]')!
      .click(),
  );
  await follow({ type: "pdf", page: 25 });
  expect(scroll().scrollTop).toBe(0);
  await act(async () =>
    finish({ revision: 1, entries: { methods: { collapsed: true } } }),
  );
  expect(scroll().scrollTop).toBe(230);
});
it("does not move the viewport while the user selects navigation entries", async () => {
  const scroll = followGeometry();
  await follow({ type: "pdf", page: 1 });
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[aria-label="多选目录"]')!.click(),
  );
  await follow({ type: "pdf", page: 25 });
  expect(scroll().scrollTop).toBe(0);
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[aria-label="退出多选"]')!.click(),
  );
  expect(scroll().scrollTop).toBe(230);
  expect(mocks.save).not.toHaveBeenCalled();
});

it.each(["ctrlKey", "metaKey"])(
  "adds a Shift range to a %s selection",
  async (modifier) => {
    await render(chapters);
    const click = (page: number, shiftKey = false) =>
      act(async () => {
        rowOf("Chapter " + page)
          .querySelector("button")!
          .dispatchEvent(
            new MouseEvent("click", {
              bubbles: true,
              [modifier]: true,
              shiftKey,
            }),
          );
      });
    await click(1);
    await click(4);
    await click(3, true);
    expect(
      [...host.querySelectorAll(".multi-selected")].map((row) =>
        row.getAttribute("data-navigation-id"),
      ),
    ).toEqual(["c1", "c3", "c4"]);
    expect(go).not.toHaveBeenCalled();
  },
);

it("derives the bulk action after reload and individual expansion", async () => {
  mocks.load.mockResolvedValue({
    revision: 5,
    entries: { a: { collapsed: true } },
  });
  await render();
  expect(host.querySelector('[aria-label="全部展开"]')).toBeTruthy();
  await act(async () =>
    host
      .querySelector<HTMLButtonElement>('[aria-label="展开 Parent"]')!
      .click(),
  );
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[aria-label="全部折叠"]')!.click(),
  );
  expect(mocks.save.mock.calls[1][1]).toEqual({
    revision: 6,
    entries: { a: { collapsed: true } },
  });
});

async function queueRename() {
  let fail!: () => void;
  mocks.save.mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        fail = () => reject(new Error("版本冲突"));
      }),
  );
  await render(chapters);
  for (const page of [1, 2]) {
    await act(async () =>
      rowOf("Chapter " + page).dispatchEvent(
        new KeyboardEvent("keydown", { key: "F2", bubbles: true }),
      ),
    );
    const input = host.querySelector("input")!;
    input.value = "Updated " + page;
    await act(async () =>
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      ),
    );
  }
  expect(mocks.save).toHaveBeenCalledTimes(1);
  return fail;
}
it.each([false, true])(
  "rebases a queued rename after failure, including GET retry %s",
  async (retry) => {
    const fail = await queueRename();
    if (retry) mocks.load.mockRejectedValueOnce(new Error("断开"));
    mocks.load.mockResolvedValue({
      revision: 7,
      entries: { c1: { label: "Remote" }, c2: { collapsed: true } },
    });
    await act(async () => fail());
    if (retry) {
      expect(mocks.save).toHaveBeenCalledTimes(1);
      await act(async () =>
        host.querySelector<HTMLButtonElement>('[role="alert"] button')!.click(),
      );
    }
    expect(mocks.save.mock.calls[1][1]).toEqual({
      revision: 7,
      entries: {
        c1: { label: "Remote" },
        c2: { collapsed: true, label: "Updated 2" },
      },
    });
    expect(rowOf("Updated 2")).toBeTruthy();
  },
);
it("asks for retry before overwriting a concurrent rename", async () => {
  const fail = await queueRename();
  mocks.load.mockResolvedValue({
    revision: 9,
    entries: { c2: { label: "Remote" } },
  });
  await act(async () => fail());
  expect(mocks.save).toHaveBeenCalledTimes(1);
  expect(rowOf("Remote")).toBeTruthy();
  const [reason, options] = mocks.error.mock.calls.at(-1)!;
  expect(reason).toContain("已被其他编辑修改");
  expect(reportDiagnostic).toHaveBeenCalledExactlyOnceWith({
    event: "navigation.edit_rejected",
    level: "warn",
    detail: "field_conflict",
  });
  await act(async () => options.action.onClick());
  expect(mocks.save.mock.calls[1][1]).toEqual({
    revision: 9,
    entries: { c2: { label: "Updated 2" } },
  });
});

it("does not apply a late load or revision to another document", async () => {
  let resolve!: (data: DocumentNavigation) => void;
  mocks.load.mockReturnValueOnce(
    new Promise<DocumentNavigation>((done) => {
      resolve = done;
    }),
  );
  await render();
  mocks.load.mockResolvedValue({ revision: 8, entries: {} });
  await render(outline, "next");
  await act(async () =>
    resolve({ revision: 2, entries: { a: { label: "old" } } }),
  );
  expect(rowOf("Parent")).toBeTruthy();
  await act(async () =>
    host.querySelector<HTMLButtonElement>(".navigation-toggle")!.click(),
  );
  expect(mocks.save).toHaveBeenCalledExactlyOnceWith("next", {
    revision: 8,
    entries: { a: { collapsed: true } },
  });
});
