/**
 * Receipt composition — render a resolved percentage template as a flowing
 * ESC/POS receipt.
 *
 * A label template is absolute: every cell has a dot rectangle, and text is
 * auto-scaled to the cell height. A receipt printer has neither — it prints
 * line by line on a fixed character grid, with magnifiers 1–8.
 *
 * This adapter carries the template's geometry onto that grid:
 *  - a row's `heightPercent` → the font magnification, from the cell's real dot
 *    height (Font A is 24 dots tall)
 *  - a cell's `widthPercent` → its span of character columns, so columns are
 *    preserved even when a row mixes an image with text
 *  - `fontScale` caps the auto-computed size, which is what it documents
 *  - a magnification is also reduced until the text fits its span, because a
 *    magnified glyph consumes proportionally more columns
 *
 * One ESC/POS size applies to a whole line, so all cells in a row share the
 * smallest magnification that fits any of them — that keeps the columns
 * aligned and the line visually consistent, which is how receipts read.
 *
 * Barcode / QR / image elements take their own line; a horizontal `line`
 * becomes a divider; `box` / `space` have no receipt form.
 */

import { label, type LabelBuilder, type MonochromeBitmap } from "portakal-lite";
import type { Layout } from "./layout.js";
import type { PrintSpec, ResolvedTemplate, TemplateElement } from "./types.js";

/** Font A cell size in printer dots (the ESC/POS default font). */
const FONT_A_W = 12;
const FONT_A_H = 24;
/** ESC/POS character magnification limits. */
const MIN_MAG = 1;
const MAX_MAG = 8;

/** Font-A columns that fit the printable width. */
export function receiptCharsPerLine(spec: PrintSpec, widthDots: number): number {
  if (spec.charsPerLine != null) return spec.charsPerLine;
  return Math.max(1, Math.floor(widthDots / FONT_A_W));
}

/** Pad `text` to `width` columns under an alignment. */
function pad(text: string, width: number, align: "left" | "center" | "right"): string {
  if (text.length >= width) return text.slice(0, width);
  const gap = width - text.length;
  if (align === "right") return " ".repeat(gap) + text;
  if (align === "center") {
    const left = Math.floor(gap / 2);
    return " ".repeat(left) + text + " ".repeat(gap - left);
  }
  return text + " ".repeat(gap);
}

type TextEl = Extract<TemplateElement, { type: "text" }>;

/** A text cell with its resolved column span and available dot height. */
interface TextCell {
  el: TextEl;
  /** Columns this cell occupies, from its widthPercent. */
  span: number;
  /** Column offset of this cell within the row (percent of line width). */
  startPercent: number;
  /** Dot height available to the cell (row, or column-item share). */
  heightDots: number;
}

/** Largest magnification this cell supports, before the row is considered. */
function cellMagnification(cell: TextCell): number {
  const { el } = cell;
  // Vertical: how many Font-A rows fit the cell height.
  const vFit = Math.floor(cell.heightDots / FONT_A_H);
  // Horizontal: a glyph `m` columns wide needs `m` columns per character.
  const hFit = el.content.length > 0 ? Math.floor(cell.span / el.content.length) : MAX_MAG;
  const cap =
    el.fontScale != null && Number.isFinite(el.fontScale)
      ? Math.max(MIN_MAG, Math.round(el.fontScale))
      : MAX_MAG;
  return Math.max(MIN_MAG, Math.min(MAX_MAG, cap, vFit, hFit));
}

/** Emit one text run: cells tiled at their column offsets, sharing one size. */
function emitTextRow(
  b: LabelBuilder,
  cells: TextCell[],
  charsPerLine: number,
): void {
  // A single printer size applies to the line, so take the smallest fit.
  const mag = cells.reduce((m, cell) => Math.min(m, cellMagnification(cell)), MAX_MAG);
  const first = cells[0]!.el;

  // A lone cell spanning the whole line needs no padding — the printer aligns
  // it across the full width.
  if (cells.length === 1 && cells[0]!.startPercent === 0 && cells[0]!.span >= charsPerLine) {
    b.text(first.content, {
      align: first.align ?? "left",
      bold: first.bold,
      reverse: first.reverse,
      size: mag,
    });
    return;
  }

  // Otherwise tile at column offsets. Alignment inside each cell is resolved
  // here because the printer sees a single string. `startPercent` is absolute
  // within the row, so a run that follows a block element keeps its indent.
  let line = "";
  for (const cell of cells) {
    const offset = Math.round((charsPerLine * cell.startPercent) / 100);
    if (offset > line.length) line += " ".repeat(offset - line.length);
    // A magnified glyph occupies `mag` columns, so its text spans fewer.
    const usable = Math.max(1, Math.floor(cell.span / mag));
    line += pad(cell.el.content, usable, cell.el.align ?? "left");
  }

  b.text(line.trimEnd(), { size: mag, bold: first.bold, reverse: first.reverse });
}

/** Emit a barcode or QR code on its own line. */
function emitBlock(b: LabelBuilder, el: TemplateElement): void {
  if (el.type === "barcode") {
    b.barcode(el.content, {
      symbology: el.symbology ?? "code128",
      readable: el.showText ?? true,
      render: el.render,
    });
  } else if (el.type === "qrcode") {
    b.qrcode(el.content, {
      ecc: el.ecc ?? "H",
      showText: el.showText,
      render: el.render,
    });
  }
}

export interface ReceiptBuild {
  builder: LabelBuilder;
  charsPerLine: number;
}

/**
 * Build a flowing ESC/POS label from a resolved template.
 *
 * `layout` supplies each cell's dot rectangle, so sizing follows the template's
 * own geometry (row heights and column widths) rather than guessing.
 * `resolveImage` converts an image element's inline descriptor to a bitmap;
 * it's injected so this module stays free of the descriptor format.
 */
export function buildReceiptLabel(
  resolved: ResolvedTemplate,
  spec: PrintSpec,
  layout: Layout,
  resolveImage: (src: string) => MonochromeBitmap,
): ReceiptBuild {
  const charsPerLine = receiptCharsPerLine(spec, layout.widthDots);
  const b = label({
    width: layout.widthDots,
    unit: "dot",
    dpi: spec.dpi ?? 203,
    charsPerLine,
    copies: spec.copies,
  });

  // `layout.cells` is one flat entry per cell, in render order.
  let cellIdx = 0;

  for (const row of resolved.rows) {
    /** Text cells accumulated since the last flush. */
    let pending: TextCell[] = [];
    const flush = (): void => {
      if (pending.length > 0) emitTextRow(b, pending, charsPerLine);
      pending = [];
    };

    // Track width consumed so far so each cell knows its column offset.
    let consumedPercent = 0;
    const pushText = (el: TextEl, widthPercent: number, heightDots: number): void => {
      const span = Math.max(1, Math.round((charsPerLine * widthPercent) / 100));
      pending.push({ el, span, startPercent: consumedPercent, heightDots });
      consumedPercent += widthPercent;
    };

    for (const cell of row.cells) {
      const bounds = layout.cells[cellIdx++]!;
      const el = cell.element;

      if (el.type === "text") {
        pushText(el, cell.widthPercent, bounds.height);
      } else if (el.type === "barcode" || el.type === "qrcode") {
        flush();
        emitBlock(b, el);
        consumedPercent += cell.widthPercent;
      } else if (el.type === "image") {
        flush();
        b.image(resolveImage(el.src));
        consumedPercent += cell.widthPercent;
      } else if (el.type === "line") {
        flush();
        // A rule on paper is a divider on a receipt.
        b.text("-".repeat(charsPerLine), { align: "left" });
        consumedPercent += cell.widthPercent;
      } else if (el.type === "box" && el.child?.type === "text") {
        pushText(el.child, cell.widthPercent, bounds.height);
      } else if (el.type === "column") {
        flush();
        // Items stack inside one cell; each gets its share of the cell height.
        for (const item of el.items) {
          const child = item.element;
          const itemHeight = Math.max(1, Math.round((bounds.height * item.heightPercent) / 100));
          if (child.type === "text") {
            const span = Math.max(1, Math.round((charsPerLine * cell.widthPercent) / 100));
            const mag = cellMagnification({ el: child, span, startPercent: 0, heightDots: itemHeight });
            b.text(child.content, {
              align: child.align ?? "left",
              bold: child.bold,
              reverse: child.reverse,
              size: mag,
            });
          } else if (child.type === "image") {
            b.image(resolveImage(child.src));
          } else {
            emitBlock(b, child);
          }
        }
        consumedPercent += cell.widthPercent;
      }
      // `box` (without a text child) and `space` have no receipt form.
    }

    flush();
  }

  return { builder: b, charsPerLine };
}
