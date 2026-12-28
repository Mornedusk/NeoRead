import { blockAsset } from "../block-content";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import type {
  PDFBlock,
  PDFBlockAction,
  ReaderSelection,
  TranslationBlock,
} from "@neoread/core";
import {
  BlockActions,
  blockActionsHold,
  blockToolsKey,
  type BlockTool,
} from "../BlockActions";
import { copyText } from "../chat/clipboard";
import { readingTranslation, reflowBlockText, translatedText } from "./reflow";

/**
 * Translation-pane hover, kept out of React state so a hover never re-renders
 * the paragraph list. It marks the hovered paragraph with data-hovered and
 * moves one shared toolbar into it. The toolbar is a DOM child of the
 * paragraph but renders in its own React root, so React reports a pointer
 * moving onto it as leaving the paragraph: leave handlers check
 * `movesOntoToolbar`, and the toolbar reports its own exits through `onLeave`.
 * Leaving goes through `deferLeave`, so the toolbar stays clickable while the
 * pointer crosses a gap to it.
 */
export class TranslationHover<B extends PDFBlock> {
  private host = document.createElement("div");
  private root = createRoot(this.host);
  private block?: B;
  private marked?: HTMLElement;
  private leaving?: ReturnType<typeof setTimeout>;
  /** The tools last rendered, so a state change re-renders only when needed. */
  private toolKey = "";

  constructor(
    private onAction: (block: B, action: PDFBlockAction) => void,
    onLeave: () => void,
    private tools: (block: B) => BlockTool[] = () => [],
  ) {
    this.host.className = "translation-block-actions";
    this.host.addEventListener("pointerover", () => this.stay());
    // Back into its own paragraph keeps the hover; anywhere else ends it, and
    // another paragraph's enter then marks that one.
    this.host.addEventListener("pointerout", (event) => {
      const to = event.relatedTarget as Node | null;
      if (!this.host.contains(to) && !this.marked?.contains(to)) onLeave();
    });
  }

  /** Ends the hover after the hold unless the pointer comes back first. */
  deferLeave(leave: () => void) {
    this.leaving ??= setTimeout(leave, blockActionsHold);
  }

  private stay() {
    clearTimeout(this.leaving);
    this.leaving = undefined;
  }

  /** Source hover only marks the row. Translation hover supplies its actions. */
  set(paragraph?: HTMLElement, block?: B) {
    this.stay();
    if (paragraph !== this.marked) {
      this.marked?.removeAttribute("data-hovered");
      paragraph?.setAttribute("data-hovered", "true");
      this.marked = paragraph;
    }
    if (!paragraph || !block) {
      this.hideActions();
      return;
    }
    if (this.host.parentElement === paragraph && this.block === block) return;
    this.render(block);
    paragraph.append(this.host);
  }

  private render(block: B) {
    const tools = this.tools(block);
    const key = blockToolsKey(tools);
    if (this.block === block && this.toolKey === key) return;
    this.block = block;
    this.toolKey = key;
    this.root.render(
      createElement(BlockActions<B>, {
        key: block.id,
        block,
        onAction: this.onAction,
        tools,
      }),
    );
  }

  /** Re-renders a shown toolbar after its paragraph's translation changed. */
  refresh() {
    if (this.block && this.host.isConnected) this.render(this.block);
  }

  clear() {
    this.set();
  }

  /** Hides the toolbar but keeps the hovered paragraph marked. */
  hideActions() {
    this.host.remove();
  }

  destroy() {
    this.clear();
    // Unmounting during a React commit warns; the root is ours alone.
    queueMicrotask(() => this.root.unmount());
  }
}

/** Whether a pointerleave moves onto the paragraph toolbar. */
export function movesOntoToolbar(event: { relatedTarget: EventTarget | null }) {
  return (
    event.relatedTarget instanceof Element &&
    !!event.relatedTarget.closest(".translation-block-actions")
  );
}

/** A paragraph's complete translation as a quote anchored to the translation. */
export function blockTranslationQuote(
  block: PDFBlock,
  translation?: TranslationBlock,
): ReaderSelection | undefined {
  translation = readingTranslation(block, translation);
  const text = translatedText(translation);
  if (!translation || !text) return;
  const mark = {
    blockId: block.id,
    sourceHash: translation.sourceHash,
    sentenceIndexes: translation.sentences.map((_, index) => index),
    start: 0,
    end: text.length,
  };
  return {
    text,
    location: {
      type: "pdf",
      page: block.page,
      rects: [block.bounds],
      translation: mark,
    },
  };
}

/**
 * Translation-pane actions: copy gives the translation, ask-AI quotes the
 * source and translation together. Images keep their source actions.
 */
export function translationBlockAction<B extends PDFBlock>(
  block: B,
  action: PDFBlockAction,
  translation: TranslationBlock | undefined,
  forward: (
    block: B,
    action: PDFBlockAction,
    translation?: ReaderSelection,
  ) => void,
) {
  if (blockAsset(block)) {
    forward(block, action);
    return;
  }
  if (action === "copy") {
    // Formulas, references and unfinished paragraphs copy their source.
    void copyText(reflowBlockText(block, translation, "target"));
    return;
  }
  forward(block, action, blockTranslationQuote(block, translation));
}
