import type { Parent, PhrasingContent } from "mdast";
import type { Extension as MarkdownExtension } from "mdast-util-from-markdown";
import type { Extension, State, Tokenizer } from "micromark-util-types";
import type { Plugin } from "unified";

declare module "micromark-util-types" {
  interface TokenTypeMap {
    layoutScript: "layoutScript";
  }
}

interface LayoutScript extends Parent {
  type: "layoutScript";
  data: {
    hName: "sub" | "sup";
    hProperties: { "data-script": string };
  };
  children: PhrasingContent[];
}

declare module "mdast" {
  interface PhrasingContentMap {
    layoutScript: LayoutScript;
  }
  interface RootContentMap {
    layoutScript: LayoutScript;
  }
}

// Claim a complete PDF script before attention can pair its underscore
// with a later one. A failed attempt rolls back to Markdown's own constructs.
const tokenize: Tokenizer = function (effects, ok, nok) {
  let size = 0;
  const start: State = (code) => {
    effects.enter("layoutScript");
    effects.consume(code);
    return open;
  };
  const open: State = (code) => {
    if (code !== 123) return nok(code);
    effects.consume(code);
    return body;
  };
  const body: State = (code) => {
    if (code === null || code < -2 || code === 123) return nok(code);
    if (code === 125) {
      if (!size) return nok(code);
      effects.consume(code);
      effects.exit("layoutScript");
      return ok;
    }
    // Micromark pads tabs (-2) with virtual spaces (-1) of zero source width.
    if (code !== -1 && ++size > 128) return nok(code);
    effects.consume(code);
    return body;
  };
  return start;
};

const syntax: Extension = { text: { 94: { tokenize }, 95: { tokenize } } };
const markdown: MarkdownExtension = {
  enter: {
    layoutScript(token) {
      const raw = this.sliceSerialize(token);
      // Link and image labels are resolved after inline tokenization.
      if (this.stack.some((n) => n.type === "link" || n.type === "image")) {
        this.enter({ type: "text", value: raw }, token);
        return;
      }
      this.enter(
        {
          type: "layoutScript",
          data: {
            hName: raw[0] === "^" ? "sup" : "sub",
            hProperties: { "data-script": raw },
          },
          children: [{ type: "text", value: raw.slice(2, -1) }],
        },
        token,
      );
    },
  },
  exit: {
    layoutScript(token) {
      this.exit(token);
    },
  },
};

export const remarkLayoutScripts: Plugin = function () {
  const data = this.data();
  (data.micromarkExtensions ??= []).push(syntax);
  (data.fromMarkdownExtensions ??= []).push(markdown);
};
