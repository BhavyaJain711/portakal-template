/**
 * The bridge: resolve a template + data against a PrintSpec, build a
 * portakal-lite label (the IR), and compile to TSC/TSPL2 and ZPL II strings
 * (plus an SVG preview).
 *
 * All content flows through portakal-lite's hardened builder methods — this
 * package never emits raw printer commands.
 */

import {
  ESCPOS_FONT_CELLS,
  escpos as escposLang,
  escposFontForTsc,
  formatESCPOSBytes,
  formatTSCBytes,
  label,
  toEscapeString,
  tsc as tscLang,
  zpl as zplLang,
  type LabelBuilder,
} from "portakal-lite";
import type {
  PrintSpec,
  ResolvedCell,
  ResolvedTemplate,
  TemplateSchema,
} from "./types.js";
import { resolveTemplate, TemplateError } from "./templating.js";
import { parseBitmap } from "./image.js";
import { buildReceiptLabel } from "./receipt.js";
import { layoutTemplate, toDots, type Bounds, type Layout } from "./layout.js";
import { layoutText, scaleBarcode, scaleQr } from "./autoscale.js";

export interface CompileOptions {
  /** Physical print parameters (required — the template is device-agnostic). */
  spec: PrintSpec;
  /** Cell padding in dots (default 2, or template `padding`). */
  padding?: number;
  /** Extra data context (merged under the template's top-level keys). */
  data?: Record<string, unknown>;
}

export interface CompiledTemplate {
  /** The wire stream to send to the printer. Binary — raw BITMAP pixel bytes. */
  tsc: Uint8Array;
  /**
   * Display rendering of `tsc`: ASCII commands with any BITMAP payload elided.
   * For showing in a UI or log — NEVER send this to a printer.
   */
  tscText: string;
  /** ZPL II command string. */
  zpl: string;
  /** ESC/POS byte stream (receipt printers). Send these bytes as-is. */
  escpos: Uint8Array;
  /**
   * Display rendering of `escpos`: recognised commands as compact tokens with
   * any binary payload elided. For a UI/log — never send this to a printer.
   */
  escposText: string;
  /**
   * Lossless C-style escape string of the `escpos` bytes (`\x1B\x40…`).
   * Reproduces the exact stream via `printf '%b'`, or decodes with
   * `fromEscapeString`. Use this to carry the bytes through a text channel.
   */
  escposEscape: string;
  /** SVG preview (via portakal-lite). */
  svg: string;
  /** ESC/POS receipt-style SVG preview (via portakal-lite). */
  svgEscpos: string;
  /** The resolved dot layout (for debugging / custom use). */
  layout: Layout;
}

/**
 * Decide ESC/POS placement from the template's own structure.
 *
 * Page mode is what makes ESC/POS honour an absolute layout, but a plain
 * receipt (one element per row) reads better and prints faster in flowing
 * mode. So we only switch to page mode when the template genuinely needs
 * absolute placement — the same signals that make TSC/ZPL use x/y:
 *
 *  - a row with two or more cells  → things sit side by side (logo | text)
 *  - a `column` element            → things stack inside one cell
 *  - a `box` with a child          → a child positioned inside a frame
 *
 * This is derived, never configured: the template stays language-agnostic.
 */
export function escposLayoutFor(resolved: ResolvedTemplate): "flow" | "page" {
  const needsAbsolute = (el: ResolvedCell["element"] | undefined): boolean => {
    if (!el) return false;
    if (el.type === "column") return true;
    if (el.type === "box") return el.child != null || needsAbsolute(el.child);
    return false;
  };

  for (const row of resolved.rows) {
    if (row.cells.length > 1) return "page";
    for (const cell of row.cells) {
      if (needsAbsolute(cell.element)) return "page";
    }
  }
  return "flow";
}

/**
 * ESC/POS built-in font cell in dots — what a `GS !` magnifier scales.
 *
 * Standard ESC/POS has no scalable font, so `GS !` can only multiply a fixed
 * cell by a whole number. Font A (12×24) is the default, but a 42-dot row can
 * then only use 24 dots (57% of the height) and a 19-dot row overflows. Font B
 * (9×17) quantizes far less — the same rows fill 81% and 89% — so pages use
 * the space they were given.
 */
const ESCPOS_FONT_B = { w: 9, h: 17 };

/** `GS !` encodes each axis in 3 bits, so 8× is the hardware maximum. */
const ESCPOS_MAX_MAGNIFIER = 8;

/**
 * Build a portakal-lite label builder from a resolved template + layout.
 *
 * `escposLayout: "page"` sizes text for ESC/POS Font A (12×24) instead of the
 * TSC dot-font table, so a magnifier computed here covers the same cell the
 * preview and printer use.
 */
export function buildLabel(
  resolved: ResolvedTemplate,
  layout: Layout,
  dpi = 203,
  fontBase?: { width: number; height: number },
  font0Mode: "multiplier" | "points" = "multiplier",
  charWidthFactor?: number,
  printParams: Partial<
    Pick<
      PrintSpec,
      | "gap"
      | "margin"
      | "speed"
      | "density"
      | "direction"
      | "copies"
      | "charsPerLine"
    >
  > = {},
  unit: "mm" | "inch" | "dot" = "mm",
  /**
   * Target-specific overrides. Default (absent) = TSC/ZPL sizing, unchanged.
   * For ESC/POS page mode pass `dotFont` (the font cell in dots) and `layout:"page"`.
   */
  target: {
    dotFont?: { w: number; h: number };
    layout?: "flow" | "page";
    /** Ceiling on the character magnifier (ESC/POS `GS !` = 8). */
    maxMagnifier?: number;
    /** ESC/POS built-in font to select (`ESC M`); sizes with `dotFont`. */
    escposFont?: "A" | "B";
  } = {},
): LabelBuilder {
  // The builder is constructed in dot space; convert any physical (mm/inch)
  // print params so they're not misinterpreted as dots.
  const toDotsIfPhysical = (v: number | undefined): number | undefined =>
    v != null ? (unit === "dot" ? Math.round(v) : Math.round(toDots(v, unit, dpi))) : undefined;

  const rawMarginNum = typeof printParams.margin === "number" ? printParams.margin : undefined;
  const rawMarginObj =
    typeof printParams.margin === "object" && printParams.margin !== null ? printParams.margin : undefined;

  const marginParam =
    rawMarginNum != null
      ? toDotsIfPhysical(rawMarginNum)
      : rawMarginObj != null
        ? {
            top: toDotsIfPhysical(rawMarginObj.top),
            bottom: toDotsIfPhysical(rawMarginObj.bottom),
            left: toDotsIfPhysical(rawMarginObj.left),
            right: toDotsIfPhysical(rawMarginObj.right),
          }
        : undefined;

  const b = label({
    width: layout.widthDots,
    height: layout.heightDots,
    unit: "dot",
    dpi,
    fontBase,
    font0Mode,
    charWidthFactor,
    gap: toDotsIfPhysical(printParams.gap),
    margin: marginParam,
    speed: printParams.speed,
    density: printParams.density,
    direction: printParams.direction,
    copies: printParams.copies,
    charsPerLine: printParams.charsPerLine,
    layout: target.layout,
    escposFont: target.escposFont,
  });

  let cellIdx = 0;
  for (const row of resolved.rows) {
    for (const cell of row.cells) {
      const bounds = layout.cells[cellIdx]!;
      cellIdx++;
      addElement(
        b,
        cell,
        bounds,
        dpi,
        fontBase,
        font0Mode,
        charWidthFactor,
        target.dotFont,
        target.maxMagnifier,
        target.escposFont,
      );
    }
  }
  return b;
}

/** Add one cell's element to the portakal-lite builder at its dot bounds. */
function addElement(
  b: LabelBuilder,
  cell: ResolvedCell,
  bounds: Bounds,
  dpi: number,
  fontBase?: { width: number; height: number },
  font0Mode: "multiplier" | "points" = "multiplier",
  charWidthFactor?: number,
  dotFont?: { w: number; h: number },
  maxMagnifier?: number,
  defaultEscFont?: "A" | "B",
): void {
  const el = cell.element;
  const { x, y, width, height } = bounds;

  switch (el.type) {
    case "text": {
      // Manual layout: compute aligned/wrapped positions, emit plain TEXT
      // commands (no BLOCK) so it works on every TSPL printer.
      const elFactor = el.charWidthFactor ?? charWidthFactor;
      const textScale = bounds.textScale ?? 1;
      // ESC/POS only (`dotFont` set): honour the template's font choice by
      // selecting the built-in font whose cell is nearest, and size against
      // that same cell. Font "0" is scalable and has no fixed TSC cell to
      // match, so it falls back to the label default — stated explicitly,
      // because `ESC M` is stateful and would otherwise inherit whatever the
      // previous element selected.
      const escFont = dotFont ? (escposFontForTsc(el.font) ?? defaultEscFont ?? undefined) : undefined;
      const textCell = escFont ? ESCPOS_FONT_CELLS[escFont] : dotFont;
      const laid = layoutText(el.content, { x, y, width, height }, {
        font: el.font ?? "1",
        fontScale: el.fontScale,
        wrap: el.wrap ?? true,
        align: el.align ?? "left",
        verticalCenter: false,
        dpi,
        fontBase,
        font0Mode,
        charWidthFactor: elFactor,
        textScale,
        dotFont: textCell,
        maxMagnifier,
      });
      for (const line of laid.lines) {
        b.text(line.text, {
          x: line.x,
          y: line.y,
          font: laid.font,
          size: laid.size,
          escposFont: escFont,
          // Widen on the x-axis only: the row height (y-axis) stays fixed by
          // the cell, so the printed glyphs stretch horizontally like BarTender.
          // `emitX` is the multiplier `layoutText` aligned against — rounded and
          // clamped to what the printer and the cell can express — so taking it
          // verbatim keeps the drawn glyph width equal to the aligned width.
          xScale: line.emitX,
          // Pass alignment through so the preview can anchor text.
          align: el.align,
          reverse: el.reverse,
          charWidthFactor: elFactor,
        } as Parameters<LabelBuilder["text"]>[1]);
      }
      break;
    }

    case "barcode": {
      const scaled = scaleBarcode(el.content, { x, y, width, height }, { symbology: el.symbology });
      const barX = x + Math.max(0, Math.floor((width - scaled.estimatedWidth) / 2));
      b.barcode(el.content, {
        x: barX,
        y,
        symbology: el.symbology ?? "code128",
        height: scaled.height,
        moduleWidth: scaled.moduleWidth,
        ratio: scaled.ratio,
        readable: el.showText ?? true,
        render: el.render,
      });
      break;
    }

    case "qrcode": {
      const scaled = scaleQr({ x, y, width, height });
      b.qrcode(el.content, {
        x,
        y,
        cellSize: scaled.cellSize,
        ecc: el.ecc ?? "H",
        showText: el.showText,
        render: el.render,
      });
      break;
    }

    case "line": {
      const thickness = el.thickness ?? 2;
      if (el.orientation === "vertical") {
        b.line({ x1: x, y1: y, x2: x, y2: y + height, thickness });
      } else {
        b.line({ x1: x, y1: y, x2: x + width, y2: y, thickness });
      }
      break;
    }

    case "box": {
      b.box({ x, y, width, height, thickness: el.thickness ?? 2, radius: el.radius });
      if (el.child) {
        if (el.child.type === "text") {
          // Text child: vertically center in the box, align per the element.
          const elFactor = el.child.charWidthFactor ?? charWidthFactor;
          const textScale = bounds.textScale ?? 1;
          // Same per-element ESC/POS font selection as a plain text cell.
          const escFont = dotFont
            ? (escposFontForTsc(el.child.font) ?? defaultEscFont ?? undefined)
            : undefined;
          const textCell = escFont ? ESCPOS_FONT_CELLS[escFont] : dotFont;
          const laid = layoutText(el.child.content, { x, y, width, height }, {
            font: el.child.font ?? "1",
            fontScale: el.child.fontScale,
            wrap: el.child.wrap ?? true,
            align: el.child.align ?? "left",
            verticalCenter: true,
            dpi,
            fontBase,
            font0Mode,
            charWidthFactor: elFactor,
            textScale,
            dotFont: textCell,
            maxMagnifier,
          });
          for (const line of laid.lines) {
            b.text(line.text, {
              x: line.x,
              y: line.y,
              font: laid.font,
              size: laid.size,
              // Keep TSC/ZPL's historical expression; only a fixed-cell target
              // needs the rounded/clamped `emitX` (see the plain text case).
              xScale: dotFont ? line.emitX : line.xSize * textScale,
              align: el.child.align,
              charWidthFactor: elFactor,
              escposFont: escFont,
            } as Parameters<LabelBuilder["text"]>[1]);
          }
        } else {
          addElement(b, { widthPercent: 100, element: el.child }, bounds, dpi, fontBase, font0Mode, charWidthFactor, dotFont, maxMagnifier, defaultEscFont);
        }
      }
      break;
    }

    case "column": {
      // Vertical stack inside one cell: item heights are percentages of the
      // cell height. Tile by cumulative rounding so the items cover the cell
      // exactly — rounding is applied to the boundaries, never the heights, so
      // there are no 1-dot gaps or overlaps between neighbours.
      const items = el.items ?? [];
      if (items.length === 0) {
        throw new TemplateError("column must have at least one item");
      }
      const total = items.reduce((acc, item) => acc + item.heightPercent, 0);
      if (Math.abs(total - 100) > 0.001) {
        throw new TemplateError(`column item heights sum to ${total}, expected ~100`);
      }
      let cum = 0;
      for (const item of items) {
        const y0 = y + Math.round((height * cum) / 100);
        cum += item.heightPercent;
        const y1 = y + Math.round((height * cum) / 100);
        addElement(
          b,
          { widthPercent: 100, element: item.element },
          // Propagate textScale so the item keeps the row's glyph stretch.
          { x, y: y0, width, height: Math.max(1, y1 - y0), textScale: bounds.textScale },
          dpi,
          fontBase,
          font0Mode,
          charWidthFactor,
          dotFont,
          maxMagnifier,
          defaultEscFont,
        );
      }
      break;
    }

    case "image": {
      // A pre-made 1-bit bitmap descriptor. TSC BITMAP / ZPL ^GFA print at the
      // raster's native pixel size (neither can scale), so the descriptor must
      // already be sized to fit the cell — the builder resizes on pick. Center
      // it in the cell (both the compiler and the preview use this x,y).
      const bitmap = parseBitmap(el.src);
      b.image(bitmap, {
        x: x + Math.max(0, Math.floor((width - bitmap.width) / 2)),
        y: y + Math.max(0, Math.floor((height - bitmap.height) / 2)),
      });
      break;
    }

    case "space":
      break;
  }
}

/**
 * Compile a template + data against a print spec into TSC/ZPL/ESC-POS output
 * plus SVG previews. The same resolved builder feeds all three languages, so a
 * template adapts to a label printer or a receipt printer unchanged.
 */
export function compileTemplate(
  schema: TemplateSchema,
  data: Record<string, unknown>,
  opts: CompileOptions,
): CompiledTemplate {
  const padding = opts.padding ?? schema.padding ?? 2;
  const resolved = resolveTemplate(schema, data);
  const layout = layoutTemplate(resolved, opts.spec, padding);
  const { dpi = 203, fontBase, font0Mode, charWidthFactor, unit = "mm" } = opts.spec;
  // Placement is derived from the template's structure, so the schema stays
  // device-agnostic and one template still drives TSC, ZPL and ESC/POS.
  const escposLayout = escposLayoutFor(resolved);

  // TSC and ZPL share one builder, sized with the TSC dot-font table.
  const builder = buildLabel(
    resolved,
    layout,
    dpi,
    fontBase,
    font0Mode,
    charWidthFactor,
    opts.spec,
    unit,
  );
  const svg = tscLang.preview(builder);
  const tscBytes = tscLang.compile(builder);

  let escposBytes: Uint8Array;
  let svgEscpos: string;
  if (escposLayout === "page") {
    // Absolute layout: place each element at its cell's dot rectangle. Text is
    // sized against the ESC/POS Font B cell (9×17), not TSC's 8×12, so the
    // magnifier covers the cell without overflowing. This builder is separate
    // from the TSC/ZPL one precisely so their sizing is unaffected.
    const pageBuilder = buildLabel(
      resolved,
      layout,
      dpi,
      fontBase,
      font0Mode,
      charWidthFactor,
      opts.spec,
      unit,
      // Label-wide default is Font B; elements with a fixed TSC font ("1"–"8")
      // override it per element via `escposFontForTsc`.
      { dotFont: ESCPOS_FONT_B, layout: "page", maxMagnifier: ESCPOS_MAX_MAGNIFIER, escposFont: "B" },
    );
    escposBytes = escposLang.compile(pageBuilder);
    svgEscpos = escposLang.preview(pageBuilder);
  } else {
    // A simple flowing receipt reads better line-by-line: recompose it from
    // the resolved rows instead of the absolute layout (see receipt.ts).
    const receipt = buildReceiptLabel(resolved, opts.spec, layout, parseBitmap);
    escposBytes = escposLang.compile(receipt.builder);
    svgEscpos = escposLang.preview(receipt.builder);
  }

  return {
    tsc: tscBytes,
    tscText: formatTSCBytes(tscBytes),
    zpl: zplLang.compile(builder),
    escpos: escposBytes,
    escposText: formatESCPOSBytes(escposBytes),
    escposEscape: toEscapeString(escposBytes),
    svg,
    svgEscpos,
    layout,
  };
}
