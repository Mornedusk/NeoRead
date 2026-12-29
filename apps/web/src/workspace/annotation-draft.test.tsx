// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { api, RequestError } from "@neoread/api";
import {
  defaultTheme,
  type Annotation,
  type Document as ReaderDocument,
  type ReaderAdapter,
  type ReaderSelection,
} from "@neoread/core";
import { tabCloseWarning } from "../document-tab-guards";
import { useAnnotationState } from "./useAnnotationState";
import { useAnnotationActions } from "./useAnnotationActions";
import { useWorkspaceLifetime } from "./useWorkspaceLifetime";
import { ReaderOverlays } from "./ReaderOverlays";

vi.mock("../useAnnotationUpdates", () => ({ useAnnotationUpdates: () => {} }));
vi.mock("sonner", () => ({
  toast: { info: vi.fn(), success: vi.fn(), error: vi.fn() },
}));

function stub<T>(members: Partial<T>): T {
  return members as T;
}
const doc = stub<ReaderDocument>({ id: "doc" });
const anchor = { x: 20, top: 30, bottom: 40 };
const source: ReaderSelection = {
  text: "source",
  location: { type: "pdf", page: 2 },
  anchor,
};
const translation: ReaderSelection = {
  text: "译文",
  location: {
    type: "pdf",
    page: 3,
    translation: {
      ranges: [
        {
          blockId: "b",
          sourceHash: "h",
          start: 0,
          end: 2,
          quote: "译文",
          targetText: "译文",
        },
      ],
    },
  },
};
const mixed = { ...source, text: "source 译文", parts: [source, translation] };
const note: Annotation = {
  id: "a",
  documentId: doc.id,
  kind: "note",
  location: source.location,
  quote: source.text,
  note: "原笔记",
  color: "",
  createdAt: "",
};
const adapter = stub<ReaderAdapter>({
  clearSelection: vi.fn(),
  getLocation: () => source.location,
});
type Inputs = Parameters<typeof useAnnotationActions>[0] &
  Omit<Parameters<typeof useWorkspaceLifetime>[0], "draft">;
let state: ReturnType<typeof useAnnotationState>;
let actions: ReturnType<typeof useAnnotationActions>;
let root: Root;
function Fixture({ active = true, overlays = false }) {
  const common = { doc, active, adapter, theme: defaultTheme };
  state = useAnnotationState({ ...common, blocks: [] });
  const props: Inputs = {
    ...common,
    annotationState: state,
    chatSessions: stub<Inputs["chatSessions"]>({ sending: false }),
    chatComposer: stub<Inputs["chatComposer"]>({
      prompt: "",
      quotes: [],
      images: [],
    }),
    readerNavigation: stub<Inputs["readerNavigation"]>({
      setLinkPreview: () => {},
    }),
    readerPanels: stub<Inputs["readerPanels"]>({}),
  };
  actions = useAnnotationActions(props);
  useWorkspaceLifetime({ ...props, draft: actions.draft });
  return overlays ? (
    <ReaderOverlays
      {...props}
      annotationActions={actions}
      nativeLanguage={false}
      sourceReflow={false}
    />
  ) : null;
}
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Fixture />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it("keeps the draft and its anchor across bookmarks and independent highlights", async () => {
  const save = vi
    .spyOn(api, "annotate")
    .mockImplementation(async (_, data) => ({
      ...note,
      ...data,
      id: data.kind,
    }));
  act(() => actions.editAnnotation(note, anchor));
  act(() => actions.updateDraftText("未保存"));
  act(() => actions.selectText(source));
  const before = actions.draft;
  await act(async () => {
    await actions.annotate("bookmark");
  });
  expect(actions.draft).toBe(before);
  expect(state.selection).toBe(source);
  expect(save).toHaveBeenCalledWith(
    doc.id,
    expect.objectContaining({ kind: "bookmark", quote: "", note: "" }),
  );
  await act(async () => {
    await actions.annotate("highlight");
  });
  expect(actions.draft).toBe(before);
  expect(actions.draft).toMatchObject({
    text: "未保存",
    anchor,
    annotationId: note.id,
  });
  expect(state.selection).toBeNull();
  expect(state.annotations.map((a) => a.kind)).toEqual([
    "bookmark",
    "highlight",
  ]);
});

it("warns on clearing an existing note and allows switching only after reverting it", () => {
  act(() => actions.editAnnotation(note, anchor));
  expect(tabCloseWarning(doc.id)).toBeNull();
  act(() => actions.updateDraftText(""));
  expect(tabCloseWarning(doc.id)?.message).toContain("未保存");
  act(() => actions.startNewDraft("question", source, anchor));
  expect(actions.draft).toMatchObject({ annotationId: note.id, text: "" });
  act(() => actions.updateDraftText(note.note));
  expect(tabCloseWarning(doc.id)).toBeNull();
  act(() => actions.startNewDraft("question", source, anchor));
  expect(actions.draft).toMatchObject({ kind: "question", selection: source });
  act(() => actions.updateDraftText(" "));
  expect(tabCloseWarning(doc.id)?.message).toContain("未保存");
});

it("keeps an upload and its paste position alive across tab switches, blocking close, save and replacement", async () => {
  let finish!: (value: { path: string }) => void;
  vi.spyOn(api, "uploadNoteImage").mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const update = vi.spyOn(api, "updateAnnotationNote");
  await act(async () => {
    root.render(<Fixture overlays />);
    actions.editAnnotation(note, anchor);
  });
  const tab = [
    ...document.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
  ].find((el) => el.textContent === "源码")!;
  await act(async () => tab.click());
  const input = document.querySelector<HTMLTextAreaElement>(
    "[data-annotation-preview] textarea",
  )!;
  input.setSelectionRange(1, 1);
  const paste = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(paste, "clipboardData", {
    value: {
      files: [new File(["png"], "image.png", { type: "image/png" })],
      getData: () => "",
    },
  });
  await act(async () => input.dispatchEvent(paste));
  expect(actions.draft).toMatchObject({ uploading: true });
  expect(tabCloseWarning(doc.id)?.blocked).toBe(true);
  await act(async () => {
    actions.cancelDraft();
    actions.startNewDraft("note", source, anchor);
    await actions.saveDraft();
  });
  expect(update).not.toHaveBeenCalled();
  expect(actions.draft).toMatchObject({
    annotationId: note.id,
    uploading: true,
  });
  await act(async () => root.render(<Fixture overlays active={false} />));
  expect(tabCloseWarning(doc.id)?.blocked).toBe(true);
  expect(
    document.querySelector("[data-annotation-preview]")?.hasAttribute("hidden"),
  ).toBe(true);
  const path = `assets/${"1".repeat(64)}.png`;
  await act(async () => finish({ path }));
  expect(actions.draft).toMatchObject({
    uploading: false,
    text: expect.stringContaining(`(${path})笔记`),
  });
  expect(tabCloseWarning(doc.id)?.message).toContain("未保存");
});

it("keeps the translated draft and tells the reader to reselect after a 409", async () => {
  const message = "译文已更新，请重新选择";
  vi.spyOn(api, "annotate").mockRejectedValueOnce(
    new RequestError(message, undefined, undefined, 409),
  );
  act(() => actions.startNewDraft("note", translation, anchor));
  act(() => actions.updateDraftText("原始笔记"));
  const before = actions.draft;
  await act(async () => {
    await actions.saveDraft();
  });
  expect(actions.draft).toEqual(before);
  expect(toast.error).toHaveBeenCalledWith(message);
});
it("keeps a failed draft for retry and saves only one side of a mixed note", async () => {
  const save = vi
    .spyOn(api, "annotate")
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(note);
  act(() => actions.startNewDraft("note", mixed, anchor));
  act(() => actions.updateDraftText("待保存"));
  const before = actions.draft;
  await act(async () => {
    await actions.saveDraft();
  });
  expect(actions.draft).toEqual(before);
  expect(tabCloseWarning(doc.id)?.message).toContain("未保存");
  await act(async () => {
    await actions.saveDraft();
  });
  expect(save).toHaveBeenCalledTimes(2);
  expect(save.mock.calls[1]).toEqual(save.mock.calls[0]);
  expect(save.mock.calls[0][1]).toMatchObject({
    quote: source.text,
    location: source.location,
  });
  expect(actions.draft.status).toBe("closed");
  expect(tabCloseWarning(doc.id)).toBeNull();
});

it("saves a deliberately emptied note and blocks closure until the write finishes", async () => {
  let finish!: (saved: Annotation) => void;
  const update = vi.spyOn(api, "updateAnnotationNote").mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  act(() => actions.editAnnotation(note, anchor));
  act(() => actions.updateDraftText(""));
  act(() => {
    void actions.saveDraft();
  });
  expect(update).toHaveBeenCalledExactlyOnceWith(doc.id, note.id, "");
  expect(tabCloseWarning(doc.id)?.blocked).toBe(true);
  act(() => {
    actions.cancelDraft();
    actions.startNewDraft("note", source, anchor);
    void actions.saveDraft();
  });
  expect(update).toHaveBeenCalledOnce();
  expect(actions.draft).toMatchObject({
    annotationId: note.id,
    text: "",
    saving: true,
  });
  await act(async () => finish({ ...note, note: "" }));
  expect(actions.draft.status).toBe("closed");
  expect(tabCloseWarning(doc.id)).toBeNull();
});

it("retries only the remaining highlight part, without replacing an open draft", async () => {
  const save = vi
    .spyOn(api, "annotate")
    .mockResolvedValueOnce({ ...note, id: "first" })
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ ...note, id: "second" });
  act(() => actions.startNewDraft("note", source, anchor));
  act(() => actions.updateDraftText("批注"));
  const before = actions.draft;
  act(() => actions.selectText(mixed));
  await act(async () => {
    await actions.annotate("highlight");
  });
  expect(state.annotations.map((a) => a.id)).toEqual(["first"]);
  expect(state.selection?.parts).toEqual([translation]);
  expect(actions.draft).toBe(before);
  await act(async () => {
    await actions.annotate("highlight");
  });
  expect(save.mock.calls.map(([, data]) => data.quote)).toEqual([
    "source",
    "译文",
    "译文",
  ]);
  expect(state.annotations.map((a) => a.id)).toEqual(["first", "second"]);
  expect(state.selection).toBeNull();
  expect(actions.draft).toBe(before);
});

it("ignores late save and editor callbacks when a second edit was queued before the saving render", async () => {
  let finish!: (saved: Annotation) => void;
  vi.spyOn(api, "updateAnnotationNote").mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  act(() => actions.editAnnotation(note, anchor));
  const previous = actions;
  const next = { ...note, id: "b", note: "第二条" };
  act(() => {
    void previous.saveDraft();
    previous.editAnnotation(next, anchor);
  });
  act(() => actions.updateDraftText("第二条修改"));
  const current = actions.draft;
  expect(current).toMatchObject({ annotationId: "b", text: "第二条修改" });
  await act(async () => {
    previous.setUploading(true);
    previous.updateDraftText("旧内容");
    previous.cancelDraft();
    finish(note);
  });
  expect(actions.draft).toBe(current);
  expect(state.annotations).toEqual([note]);
});
