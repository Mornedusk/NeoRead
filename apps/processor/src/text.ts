import { pdfFontVerticalMetrics } from "@neoread/core/pdf";
import type { OPS as PDFOps, PDFPageProxy, Util as PDFUtil } from "pdfjs-dist";
import type { TextSpan } from "./layout";
import { illegalControl } from "./layout-text";

// PDF.js extracts the whole source page of a cropped figure. Its operator list
// carries the Form XObject clip, while text items only identify the font.
// Keep all possible placements for reused fonts, including unbounded page text.
function formClips(
  { fnArray, argsArray }: { fnArray: number[]; argsArray: unknown[] },
  viewport: number[],
  { OPS, Util }: { OPS: typeof PDFOps; Util: typeof PDFUtil },
) {
  // A null placement set means the font also occurs outside any form.
  const clips = new Map<string, Set<number[]> | null>();
  if (!fnArray.includes(OPS.paintFormXObjectBegin)) return clips;
  let state = { matrix: viewport, clip: null as number[] | null, font: "" };
  const stack: (typeof state)[] = [];
  for (let i = 0; i < fnArray.length; i++) {
    const args = argsArray[i];
    switch (fnArray[i]) {
      case OPS.save:
      case OPS.paintFormXObjectBegin:
        stack.push(state);
        state = { ...state };
        if (fnArray[i] === OPS.paintFormXObjectBegin) {
          const [matrix, formBox] = args as [number[] | null, number[] | null];
          // In a transparency group PDF.js moves the form's BBox to the
          // preceding beginGroup, but keeps the matrix on the form itself.
          const group =
            fnArray[i - 1] === OPS.beginGroup
              ? (argsArray[i - 1] as [{ bbox: number[] | null }])[0]
              : undefined;
          const box = formBox ?? group?.bbox;
          if (matrix) state.matrix = Util.transform(state.matrix, matrix);
          // An empty intersection stays empty for all nested forms.
          if (box && state.clip?.length !== 0) {
            const bounds = [Infinity, Infinity, -Infinity, -Infinity];
            Util.axialAlignedBoundingBox(box, state.matrix, bounds);
            state.clip = state.clip
              ? (Util.intersect(state.clip, bounds) ?? [])
              : bounds;
          }
        }
        break;
      case OPS.restore:
      case OPS.paintFormXObjectEnd:
        state = stack.pop() ?? state;
        break;
      case OPS.transform:
        state.matrix = Util.transform(state.matrix, args);
        break;
      case OPS.setFont:
        state.font = (args as [string, number])[0];
        break;
      case OPS.showText:
      case OPS.showSpacedText: {
        const placements = clips.get(state.font);
        if (placements === null) break;
        if (!state.clip) {
          clips.set(state.font, null);
        } else if (placements) {
          placements.add(state.clip);
        } else {
          clips.set(state.font, new Set([state.clip]));
        }
        break;
      }
    }
  }
  return clips;
}

export async function extractTextSpans(
  page: PDFPageProxy,
  scale = 1,
): Promise<TextSpan[]> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const { Util } = pdfjs;
  const viewport = page.getViewport({ scale });
  const width = Math.ceil(viewport.width),
    height = Math.ceil(viewport.height);
  const clips = formClips(
    await page.getOperatorList(),
    viewport.transform,
    pdfjs,
  );
  const content = await page.getTextContent();
  const spans: TextSpan[] = [];
  const rows = new Map<number, TextSpan[]>();
  for (const item of content.items) {
    if (
      !("str" in item) ||
      (!item.str.trim() && !illegalControl.test(item.str))
    )
      continue;
    const transform = Util.transform(viewport.transform, item.transform);
    const em = Math.hypot(transform[2], transform[3]);
    const { ascent, heightFactor } = pdfFontVerticalMetrics(
      content.styles[item.fontName],
    );
    // PDF.js reports advance along the baseline. Project the em box onto
    // the page before testing ownership, including for rotated margin text.
    const [a, b, , , originX, originY] = transform;
    const advance = Math.abs(item.width * scale);
    let x = originX,
      y = originY - em * ascent,
      w = advance,
      h = em * heightFactor;
    let rotated: TextSpan["rotated"];
    if (b || a < 0) {
      const length = Math.hypot(a, b);
      const cos = a / length,
        sin = b / length;
      const baseline = cos * originY - sin * originX;
      rotated = {
        angle: Math.atan2(b, a),
        baseline: baseline / height,
        bounds: {
          x: (cos * originX + sin * originY) / width,
          y: (baseline - em * ascent) / height,
          width: advance / width,
          height: h / height,
        },
      };
      const rect = [Infinity, Infinity, -Infinity, -Infinity];
      Util.axialAlignedBoundingBox(
        [0, -em * ascent, advance, h - em * ascent],
        [cos, sin, -sin, cos, originX, originY],
        rect,
      );
      [x, y] = rect;
      w = rect[2] - x;
      h = rect[3] - y;
    }
    const placements = clips.get(item.fontName);
    if (placements) {
      const rect = [x, y, x + w, y + h];
      let visible = false;
      for (const clip of placements) {
        if (clip.length && Util.intersect(clip, rect)) {
          visible = true;
          break;
        }
      }
      if (!visible) continue;
    }
    const bounds = {
      x: x / width,
      y: y / height,
      width: w / width,
      height: h / height,
    };
    // Only nearly coincident copies are overprint. A repeat elsewhere is text.
    // Index by PDF-point rows so comparisons stay local, regardless of scale.
    const row = Math.floor(y / scale);
    const tolerance = Math.min(scale, h * 0.1);
    const horizontal = Math.min(tolerance, w * 0.1) / width;
    const vertical = tolerance / height;
    let overprinted = false;
    for (let nearby = row - 1; nearby <= row + 1 && !overprinted; nearby++) {
      overprinted =
        rows
          .get(nearby)
          ?.some(
            (span) =>
              span.text === item.str &&
              Math.abs(span.bounds.x - bounds.x) <= horizontal &&
              Math.abs(span.bounds.y - bounds.y) <= vertical &&
              Math.abs(span.bounds.width - bounds.width) <= horizontal &&
              Math.abs(span.bounds.height - bounds.height) <= vertical,
          ) ?? false;
    }
    if (overprinted) continue;
    const span: TextSpan = {
      text: item.str,
      baseline: transform[5] / height,
      emWidth: em / width,
      bounds,
    };
    if (h !== em) span.em = em / height;
    if (rotated) span.rotated = rotated;
    spans.push(span);
    const existing = rows.get(row);
    if (existing) existing.push(span);
    else rows.set(row, [span]);
  }
  return spans;
}
