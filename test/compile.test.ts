import { describe, expect, it } from "vitest";
import { toMonochromeBitmap, fromEscapeString } from "portakal-lite";
import { bitmapToDescriptor, compileTemplate, TemplateError } from "../src/index.js";
import type { TemplateSchema } from "../src/index.js";

/** Decode Uint8Array to string for text-command assertions. */
const decode = (buf: Uint8Array): string => new TextDecoder().decode(buf);

const orderTemplate: TemplateSchema = {
  id: "order_label",
  name: "Order Label",
  rows: [
    { heightPercent: 20, cells: [{ widthPercent: 100, element: { type: "text", content: "{{store.name}}", align: "center", bold: true } }] },
    { heightPercent: 5, cells: [{ widthPercent: 100, element: { type: "line", thickness: 2 } }] },
    { heightPercent: 15, cells: [{ widthPercent: 60, element: { type: "text", content: "Order #{{order.number}}", bold: true } }, { widthPercent: 40, element: { type: "text", content: "{{order.time}}", align: "right" } }] },
    { heightPercent: 35, cells: [{ widthPercent: 100, element: { type: "barcode", content: "{{order.number}}", showText: true } }] },
    { heightPercent: 25, cells: [{ widthPercent: 30, element: { type: "qrcode", content: "https://ordyn.app/o/{{order.id}}" } }, { widthPercent: 70, element: { type: "box", thickness: 2, child: { type: "text", content: "TOTAL: ${{order.total}}", align: "center", bold: true } } }] },
  ],
};

const data = {
  store: { name: "Acme Store" },
  order: { number: "1024", id: "abc123", time: "14:30", total: "29.48" },
};

const spec = { width: 65, height: 40, unit: "mm" as const, dpi: 203 };

describe("compileTemplate", () => {
  it("compiles to TSC with interpolated content", () => {
    const result = compileTemplate(orderTemplate, data, { spec });
    // Text uses plain TEXT commands (no BLOCK) for broad printer support.
    const tsc = decode(result.tsc);
    expect(tsc).toContain("TEXT ");
    expect(tsc).toContain("Acme Store");
    expect(tsc).toContain("Order #1024");
    expect(tsc).toMatch(/BARCODE \d+,\d+,"128",/);
    expect(tsc).toContain("TOTAL: $29.48");
  });

  it("compiles to ZPL with ^FD escaped content", () => {
    const result = compileTemplate(orderTemplate, data, { spec });
    expect(result.zpl).toContain("^XA");
    expect(result.zpl).toContain("^FD");
    expect(result.zpl).toContain("^BC"); // native code128
    expect(result.zpl).toContain("^BQ"); // native qr
    expect(result.zpl).toContain("^GB"); // box
  });

  it("produces an SVG preview", () => {
    const result = compileTemplate(orderTemplate, data, { spec });
    expect(result.svg).toContain("<svg");
    expect(result.svg).toContain("Acme Store");
  });

  it("reports resolved layout", () => {
    const result = compileTemplate(orderTemplate, data, { spec });
    expect(result.layout.cells).toHaveLength(7); // 1+1+2+1+2
  });

  it("applies row textScale to the TSC/ZPL X multiplier (height fixed)", () => {
    const scaled: TemplateSchema = {
      rows: [
        {
          heightPercent: 100,
          textScale: 2,
          cells: [{ widthPercent: 100, element: { type: "text", content: "Hi", font: "0" } }],
        },
      ],
    };
    const base = compileTemplate({ rows: [{ heightPercent: 100, cells: [{ widthPercent: 100, element: { type: "text", content: "Hi", font: "0" } }] }] }, {}, { spec });
    const result = compileTemplate(scaled, {}, { spec });
    // TSC: font "0" TEXT x,y,"0",rot,xMul,yMul — xMul doubles, yMul stays.
    const baseTsc = decode(base.tsc).match(/TEXT (\d+),(\d+),"0",(\d+),(\d+),(\d+),/);
    const scaledTsc = decode(result.tsc).match(/TEXT (\d+),(\d+),"0",(\d+),(\d+),(\d+),/);
    expect(scaledTsc![4]).toBe(String(Number(baseTsc![4]) * 2)); // xMul
    expect(scaledTsc![5]).toBe(baseTsc![5]); // yMul fixed
    // ZPL: ^A0R,h,w — w doubles, h stays.
    const baseZ = base.zpl.match(/\^A0[RNI]?,(\d+),(\d+)/);
    const scaledZ = result.zpl.match(/\^A0[RNI]?,(\d+),(\d+)/);
    expect(scaledZ![2]).toBe(String(Number(baseZ![2]) * 2)); // w
    expect(scaledZ![1]).toBe(baseZ![1]); // h fixed
  });

  it("emits fixed fonts 1-8 with multiplier sizes (not points)", () => {
    const fixed: TemplateSchema = {
      rows: [
        {
          heightPercent: 100,
          cells: [{ widthPercent: 100, element: { type: "text", content: "Hi", font: "3" } }],
        },
      ],
    };
    const result = compileTemplate(fixed, {}, { spec });
    const tsc = decode(result.tsc);
    // 40mm label @203dpi = 320 dots tall; font "3" base 16×24 → y-mul = floor(320×0.95/24) = 12, capped at 10.
    // xSize for "Hi" (2 chars, 519 wide) raw = floor(519/2/16) = 16 → capped at 2×10 = 20 → 16.
    const m = tsc.match(/TEXT (\d+),(\d+),"3",(\d+),(\d+),(\d+),/);
    expect(m).toBeTruthy();
    expect(Number(m![4])).toBeGreaterThanOrEqual(1); // xMul
    expect(Number(m![5])).toBeLessThanOrEqual(10); // yMul ≤ 10
    expect(tsc).toContain('"3"');
    // ZPL: ^A3 uses base 16×24, so h = yMul×24, w = xMul×16 (not 12).
    expect(result.zpl).toMatch(/\^A3N,\d+,\d+/);
  });

  it("respects fontScale cap on fixed fonts in compiled output", () => {
    const capped: TemplateSchema = {
      rows: [
        {
          heightPercent: 100,
          cells: [{ widthPercent: 100, element: { type: "text", content: "Hi", font: "3", fontScale: 2 } }],
        },
      ],
    };
    const result = compileTemplate(capped, {}, { spec });
    const m = decode(result.tsc).match(/TEXT (\d+),(\d+),"3",(\d+),(\d+),(\d+),/);
    expect(m).toBeTruthy();
    expect(Number(m![5])).toBe(2); // yMul capped by fontScale
  });

  it("throws on missing data key", () => {
    const bad = { ...data, order: { ...data.order, number: undefined } } as unknown as typeof data;
    expect(() => compileTemplate(orderTemplate, bad, { spec })).toThrow(TemplateError);
  });

  it("auto-normalizes row heights that don't sum to 100 (repeat scaling)", () => {
    const single: TemplateSchema = {
      rows: [{ heightPercent: 50, cells: [{ widthPercent: 100, element: { type: "space" } }] }],
    };
    // A single 50% row scales up to fill the label.
    const result = compileTemplate(single, {}, { spec });
    expect(result.layout.heightDots).toBe(320);
    expect(result.layout.cells[0]!.height).toBeGreaterThan(100);

    // Cell widths are still validated (no auto-fix there).
    const bad: TemplateSchema = {
      rows: [
        {
          heightPercent: 100,
          cells: [
            { widthPercent: 60, element: { type: "space" } },
            { widthPercent: 20, element: { type: "space" } },
          ],
        },
      ],
    };
    expect(() => compileTemplate(bad, {}, { spec })).toThrow(/widths sum/);
  });

  it("escapes hostile data in ZPL output (injection-safe)", () => {
    const hostile = {
      store: { name: "Acme^FS^XA^FDBOOM^XZ" },
      order: { number: "1024", id: "abc", time: "14:30", total: "29.48" },
    };
    const result = compileTemplate(orderTemplate, hostile, { spec });
    // The ^FH_ escape means no raw "^FS^XA" appears in the ^FD payload
    expect(result.zpl).not.toContain("^FD^FS^XA");
    expect(result.zpl).not.toContain("^FDBOOM");
  });

  it("wires gap through to TSC GAP and ZPL", () => {
    const result = compileTemplate(orderTemplate, data, { spec: { ...spec, gap: 5 } });
    // TSC GAP in mm (5mm @203dpi = 40 dots → 40/203*25.4 ≈ 5mm)
    expect(decode(result.tsc)).toContain("GAP 5 mm,0 mm");
    // ZPL has no GAP; ensure the label still compiles with the gap set
    expect(result.zpl).toContain("^XA");
  });

  it("applies a spec margin to the layout and emits ZPL ^ML", () => {
    const result = compileTemplate(orderTemplate, data, { spec: { ...spec, margin: 2 } });
    // Content is inset by 2mm (16 dots) on all sides
    expect(result.layout.cells[0]!.x).toBe(18); // 16 margin + 2 padding
    expect(result.layout.cells[0]!.y).toBe(18);
    // ZPL ^ML in dots (2mm @203dpi = 16 dots)
    expect(result.zpl).toContain("^ML16");
    // TSC has no margin command — the layout inset is the mechanism
  });

  it("returns a display string alongside the binary TSC stream", () => {
    const result = compileTemplate(orderTemplate, data, { spec });

    // tscText is showable: the commands are there and nothing is mojibake.
    expect(result.tscText).toContain("Acme Store");
    expect(result.tscText).toContain("CLS");
    expect(result.tscText).toContain("PRINT 1");
    expect(result.tscText).not.toContain("\uFFFD");
  });

  describe("ESC/POS output", () => {
    it("emits ESC @ and uses native barcode/QR commands by default", () => {
      const result = compileTemplate(orderTemplate, data, { spec });
      const arr = Array.from(result.escpos);
      expect(result.escpos).toBeInstanceOf(Uint8Array);
      expect(arr[0]).toBe(0x1b);
      expect(arr[1]).toBe(0x40);
      // Native QR: GS ( k …
      expect(arr.findIndex((b, i) => b === 0x1d && arr[i + 1] === 0x28 && arr[i + 2] === 0x6b)).toBeGreaterThan(-1);
      // Native code128: GS k 73 …
      expect(arr.findIndex((b, i) => b === 0x1d && arr[i + 1] === 0x6b && arr[i + 2] === 73)).toBeGreaterThan(-1);
    });

    it("uses page mode when cells sit side by side", () => {
      // A row with two cells needs absolute placement, so the compiler must
      // enter page mode and position each element explicitly.
      const arr = Array.from(compileTemplate(orderTemplate, data, { spec }).escpos);
      // ESC L — enter page mode
      expect(arr.findIndex((b, i) => b === 0x1b && arr[i + 1] === 0x4c)).toBeGreaterThan(-1);
      // ESC W — print area
      expect(arr.findIndex((b, i) => b === 0x1b && arr[i + 1] === 0x57)).toBeGreaterThan(-1);
      // ESC $ (absolute x) and GS $ (absolute y) are how elements are placed.
      expect(arr.findIndex((b, i) => b === 0x1b && arr[i + 1] === 0x24)).toBeGreaterThan(-1);
      expect(arr.findIndex((b, i) => b === 0x1d && arr[i + 1] === 0x24)).toBeGreaterThan(-1);
      // ESC FF — flush the page, ESC S — back to standard mode.
      expect(arr.findIndex((b, i) => b === 0x1b && arr[i + 1] === 0x0c)).toBeGreaterThan(-1);
      expect(arr.findIndex((b, i) => b === 0x1b && arr[i + 1] === 0x53)).toBeGreaterThan(-1);
    });

    it("stays in flowing mode for a single-column receipt", () => {
      // One element per row needs no absolute layout: page mode would only
      // add commands and slow the print down.
      const receipt: TemplateSchema = {
        rows: [
          { heightPercent: 50, cells: [{ widthPercent: 100, element: { type: "text", content: "Hi" } }] },
          { heightPercent: 50, cells: [{ widthPercent: 100, element: { type: "text", content: "There" } }] },
        ],
      };
      const arr = Array.from(compileTemplate(receipt, {}, { spec }).escpos);
      expect(arr.findIndex((b, i) => b === 0x1b && arr[i + 1] === 0x4c)).toBe(-1);
      expect(arr.findIndex((b, i) => b === 0x1b && arr[i + 1] === 0x57)).toBe(-1);
    });

    it("places a text cell at its absolute column in a mixed row", () => {
      // Text shares the row with an image, so it must be positioned past the
      // image's 20% column share rather than printed at the left margin.
      const bitmap = toMonochromeBitmap(new Uint8Array(8 * 8), 8, 8);
      const template: TemplateSchema = {
        rows: [
          {
            heightPercent: 100,
            cells: [
              { widthPercent: 20, element: { type: "image", src: bitmapToDescriptor(bitmap) } },
              { widthPercent: 80, element: { type: "text", content: "Offset" } },
            ],
          },
        ],
      };
      const arr = Array.from(compileTemplate(template, {}, { spec }).escpos);

      // Find the ESC $ immediately before the text bytes and read its offset.
      const textAt = new TextDecoder().decode(Uint8Array.from(arr)).indexOf("Offset");
      expect(textAt).toBeGreaterThan(-1);
      let textX = -1;
      for (let i = 0; i < textAt - 3; i++) {
        if (arr[i] === 0x1b && arr[i + 1] === 0x24) {
          textX = arr[i + 2]! | (arr[i + 3]! << 8);
        }
      }
      // The image cell is 20% of the label width; text must start past it.
      const widthDots = 519;
      expect(textX).toBeGreaterThanOrEqual(Math.round(widthDots * 0.2) - 40);
    });

    it("sizes text from the row height, not from fontScale", () => {
      // A taller row must produce a larger magnification than a short one.
      const template: TemplateSchema = {
        rows: [
          { heightPercent: 70, cells: [{ widthPercent: 100, element: { type: "text", content: "TALL" } }] },
          { heightPercent: 10, cells: [{ widthPercent: 100, element: { type: "text", content: "SHORT" } }] },
        ],
      };
      const sizes = () => {
        const arr = Array.from(compileTemplate(template, {}, { spec }).escpos);
        const out: number[] = [];
        for (let i = 0; i < arr.length; i++) {
          if (arr[i] === 0x1d && arr[i + 1] === 0x21) out.push(((arr[i + 2]! >> 4) & 7) + 1);
        }
        return out.filter((n) => n > 1); // ignore the reset to 1x1
      };
      const [tall, short] = sizes();
      expect(tall).toBeGreaterThan(short ?? 1);
    });

    it("caps the auto size at the element's fontScale", () => {
      const template: TemplateSchema = {
        rows: [
          { heightPercent: 100, cells: [{ widthPercent: 100, element: { type: "text", content: "X", fontScale: 2 } }] },
        ],
      };
      const arr = Array.from(compileTemplate(template, {}, { spec }).escpos);
      const size = arr.findIndex((b, i) => b === 0x1d && arr[i + 1] === 0x21);
      expect(((arr[size + 2]! >> 4) & 7) + 1).toBeLessThanOrEqual(2);
    });

    it("sizes page-mode text for Font A without overflowing the cell", () => {
      // A single full-width cell: the autoscaler must use ESC/POS Font A
      // (12×24), not TSC font "1" (8×12), or the magnifier overshoots.
      const template: TemplateSchema = {
        rows: [
          { heightPercent: 100, cells: [{ widthPercent: 100, element: { type: "text", content: "HELLO", font: "1" } }] },
        ],
      };
      const arr = Array.from(compileTemplate(template, {}, { spec }).escpos);
      const at = arr.findIndex((b, i) => b === 0x1d && arr[i + 1] === 0x21);
      expect(at).toBeGreaterThan(-1);
      const w = ((arr[at + 2]! >> 4) & 7) + 1;
      const h = (arr[at + 2]! & 7) + 1;
      // Cell is 519×320 dots. Text must fit: 5 chars * w * 12 ≤ 519, h * 24 ≤ 320.
      expect(5 * w * 12).toBeLessThanOrEqual(519);
      expect(h * 24).toBeLessThanOrEqual(320);
    });

    it("keeps width and height magnification independent", () => {
      // A short, wide cell must not be stretched into square glyphs — the
      // historical bug where `size` drove both axes and overflowed.
      const template: TemplateSchema = {
        rows: [
          {
            heightPercent: 10,
            cells: [
              { widthPercent: 90, element: { type: "text", content: "WIDE", font: "1" } },
              { widthPercent: 10, element: { type: "space" } },
            ],
          },
          {
            heightPercent: 90,
            cells: [{ widthPercent: 100, element: { type: "text", content: "TALL", font: "1" } }],
          },
        ],
      };
      const arr = Array.from(compileTemplate(template, {}, { spec }).escpos);
      const at = arr.findIndex((b, i) => b === 0x1d && arr[i + 1] === 0x21);
      expect(at).toBeGreaterThan(-1);
      const w = ((arr[at + 2]! >> 4) & 7) + 1;
      const h = (arr[at + 2]! & 7) + 1;
      // 10% row ≈ 32 dots tall → height stays 1×, width grows.
      expect(h).toBe(1);
      expect(w).toBeGreaterThan(1);
    });

    it("does not let page mode change TSC/ZPL text sizing", () => {
      // dotFont is an ESC/POS-only concern; the shared TSC/ZPL builder must
      // keep using the TSC dot-font table.
      const template: TemplateSchema = {
        rows: [
          {
            heightPercent: 100,
            cells: [
              { widthPercent: 50, element: { type: "text", content: "AAA", font: "1" } },
              { widthPercent: 50, element: { type: "text", content: "BBB", font: "1" } },
            ],
          },
        ],
      };
      const tsc = decode(compileTemplate(template, {}, { spec }).tsc);
      // Font "1" base is 8×12 → a 316-dot cell allows the 10× cap on both
      // axes. If ESC/POS's 12×24 metrics leaked in, this would shrink.
      expect(tsc).toMatch(/TEXT \d+,\d+,"1",\d+,10,10/);
    });

    it("ignores font0Mode — it is a TSPL-only quirk", () => {
      // `font0Mode` resolves how a *TSPL* firmware reads font "0" size
      // (multiplier vs points). ESC/POS has no scalable font: every glyph is
      // Font A × an integer `GS !` magnifier, so the setting must not reach it.
      const template: TemplateSchema = {
        rows: [
          {
            heightPercent: 100,
            cells: [
              { widthPercent: 40, element: { type: "text", content: "Hello", font: "0" } },
              { widthPercent: 60, element: { type: "text", content: "World", font: "0" } },
            ],
          },
        ],
      };
      const bytes = (mode: "multiplier" | "points") =>
        Array.from(compileTemplate(template, {}, { spec: { ...spec, font0Mode: mode } }).escpos);

      expect(bytes("points")).toEqual(bytes("multiplier"));
    });

    it("centers page-mode text using the print-capped magnifier", () => {
      // The autoscaler used to size/align against a multiplier above the
      // `GS !` ceiling (8), so the printer drew narrower glyphs than the
      // alignment assumed and centered text drifted left.
      const cell = (align: "left" | "center" | "right"): TemplateSchema => ({
        padding: 2,
        rows: [
          {
            heightPercent: 100,
            cells: [
              { widthPercent: 70, element: { type: "text", content: "AB", font: "1", align } },
              { widthPercent: 30, element: { type: "text", content: "x", font: "1" } },
            ],
          },
        ],
      });
      const xFor = (align: "left" | "center" | "right") => {
        const text = compileTemplate(cell(align), {}, { spec }).escposText;
        const m = text.match(/\[x:(\d+)\]\[y:\d+\]\[size (\d+)x(\d+)\]AB/);
        expect(m).toBeTruthy();
        return { x: Number(m![1]), wMag: Number(m![2]) };
      };

      const left = xFor("left");
      const center = xFor("center");
      const right = xFor("right");

      // 70% of 519 ≈ 359 dots; text is 2 chars × wMag × the font cell width.
      // Page mode selects Font B (9×17) — see ESCPOS_FONT_B — because a finer
      // cell quantizes better than Font A's 12×24.
      const cellWidth = 359;
      const cellW = 9;
      const textWidth = 2 * left.wMag * cellW;
      expect(center.x).toBe(2 + Math.floor((cellWidth - textWidth) / 2));
      expect(right.x).toBe(2 + cellWidth - textWidth);
      expect(left.wMag).toBeLessThanOrEqual(8); // never exceeds the GS ! ceiling
      // The drawn width must never exceed the cell it was aligned to.
      expect(textWidth).toBeLessThanOrEqual(cellWidth);
    });

    it("selects the built-in font nearest each element's TSC font", () => {
      const tpl: TemplateSchema = {
        padding: 2,
        rows: [
          // Row of two cells ⇒ page mode. Font "3" (16×24) ⇒ Font A;
          // font "1" (8×12) ⇒ Font B.
          {
            heightPercent: 50,
            cells: [
              { widthPercent: 50, element: { type: "text", content: "BIG", font: "3" } },
              { widthPercent: 50, element: { type: "text", content: "SMALL", font: "1" } },
            ],
          },
          { heightPercent: 50, cells: [{ widthPercent: 100, element: { type: "text", content: "HI", font: "0" } }] },
        ],
      };
      const text = compileTemplate(tpl, {}, { spec }).escposText;
      // Label default is Font B, so map "3" → A (0), then "1" → B (1); the
      // font "0" row has no fixed cell to match and keeps Font B (no change).
      expect(text).toContain("\\x1BM\\x00");
      expect(text).toContain("\\x1BM\\x01");
    });

    it("sizes each element against the font it selects", () => {
      const tpl: TemplateSchema = {
        padding: 2,
        rows: [
          {
            heightPercent: 100,
            cells: [
              { widthPercent: 50, element: { type: "text", content: "AB", font: "3" } }, // → A (12×24)
              { widthPercent: 50, element: { type: "text", content: "CD", font: "1" } }, // → B (9×17)
            ],
          },
        ],
      };
      const svg = compileTemplate(tpl, {}, { spec }).svgEscpos;
      // Both cells are ~half of 519; the A-sized glyph must be wider than the
      // B-sized one for the same 2 characters at the same cell height.
      const tl = [...svg.matchAll(/textLength="(\d+)"[^>]*>([A-D]{2})</g)].map((m) => ({
        w: Number(m[1]),
        t: m[2],
      }));
      const ab = tl.find((x) => x.t === "AB")!;
      const cd = tl.find((x) => x.t === "CD")!;
      expect(ab.w).toBeGreaterThan(cd.w);
    });

    it("selects Font B so short rows don't waste height", () => {
      const cell = (h: number): TemplateSchema => ({
        padding: 2,
        rows: [
          {
            heightPercent: h,
            cells: [
              { widthPercent: 50, element: { type: "text", content: "Hi", font: "1" } },
              { widthPercent: 50, element: { type: "text", content: "x", font: "1" } },
            ],
          },
        ],
      });
      const escposText = (h: number) => compileTemplate(cell(h), {}, { spec }).escposText;

      // `ESC M 1` selects Font B; Font A is the reset default and emits nothing.
      expect(escposText(20)).toContain("[init]\\x1BM\\x01");

      // A 42-dot row: Font A (24-tall) can only use 1× = 24 dots (57%), while
      // Font B (17-tall) fits 2× = 34 dots (81%). The height magnifier emitted
      // for this row is chosen against Font B.
      const m = escposText(20).match(/\[size (\d+)x(\d+)\]Hi/);
      expect(m).toBeTruthy();
      expect(Number(m![2])).toBeGreaterThanOrEqual(2);
    });

    it("emits each row as one flowing line, in order", () => {
      const result = compileTemplate(orderTemplate, data, { spec });
      const text = new TextDecoder().decode(result.escpos);
      // One LF per row (plus none for the box/space rows), not per wrapped fragment.
      const lfCount = (text.match(/\n/g) ?? []).length;
      expect(lfCount).toBeLessThanOrEqual(6);
      expect(text).toContain("Acme Store");
      expect(text).toContain("Order #1024");
      expect(text).toContain("14:30");
    });

    it("tiles two text cells onto a single line", () => {
      const template: TemplateSchema = {
        rows: [
          {
            heightPercent: 100,
            cells: [
              { widthPercent: 50, element: { type: "text", content: "Left" } },
              { widthPercent: 50, element: { type: "text", content: "Right", align: "right" } },
            ],
          },
        ],
      };
      const text = new TextDecoder().decode(compileTemplate(template, {}, { spec }).escpos);
      // Both values on the same line.
      const line = text.split("\n").find((l) => l.includes("Left"))!;
      expect(line).toContain("Right");
    });

    it("prints cells in author order (image before following text)", () => {
      const bitmap = toMonochromeBitmap(new Uint8Array(8 * 8), 8, 8);
      const template: TemplateSchema = {
        rows: [
          {
            heightPercent: 100,
            cells: [
              { widthPercent: 35, element: { type: "image", src: bitmapToDescriptor(bitmap) } },
              { widthPercent: 65, element: { type: "text", content: "After" } },
            ],
          },
        ],
      };
      const arr = Array.from(compileTemplate(template, {}, { spec }).escpos);
      // The raster header must precede the word "After".
      const raster = arr.findIndex((b, i) => b === 0x1d && arr[i + 1] === 0x76 && arr[i + 2] === 0x30);
      const after = new TextDecoder().decode(Uint8Array.from(arr)).indexOf("After");
      expect(raster).toBeGreaterThan(-1);
      expect(raster).toBeLessThan(after);
    });

    it("renders a horizontal line element as a divider", () => {
      const template: TemplateSchema = {
        rows: [
          { heightPercent: 50, cells: [{ widthPercent: 100, element: { type: "line", thickness: 2 } }] },
          { heightPercent: 50, cells: [{ widthPercent: 100, element: { type: "text", content: "After" } }] },
        ],
      };
      const text = new TextDecoder().decode(compileTemplate(template, {}, { spec }).escpos);
      expect(text).toContain("-----");
      expect(text.indexOf("-----")).toBeLessThan(text.indexOf("After"));
    });

    it("carries interpolated text through the code-page encoder", () => {
      // The receipt builder lays text out line-by-line, so a two-word value
      // stays on one line.
      const text = new TextDecoder().decode(result_textOnly());
      expect(text).toContain("Acme Store");
    });

    it("rasterizes a symbol when the element asks for render:'raster'", () => {
      const template: TemplateSchema = {
        rows: [
          {
            heightPercent: 100,
            cells: [
              {
                widthPercent: 100,
                element: { type: "qrcode", content: "https://ordyn.app/o/1", render: "raster" },
              },
            ],
          },
        ],
      };
      const arr = Array.from(compileTemplate(template, {}, { spec }).escpos);
      // GS ( k must be absent; GS v 0 present.
      expect(arr.findIndex((b, i) => b === 0x1d && arr[i + 1] === 0x28 && arr[i + 2] === 0x6b)).toBe(-1);
      expect(arr.findIndex((b, i) => b === 0x1d && arr[i + 1] === 0x76 && arr[i + 2] === 0x30)).toBeGreaterThan(-1);
    });

    it("returns an ESC/POS receipt preview SVG", () => {
      const result = compileTemplate(orderTemplate, data, { spec });
      expect(result.svgEscpos).toContain("<svg");
      expect(result.svgEscpos).toContain("— ESC/POS");
    });

    it("returns a readable ESC/POS display string", () => {
      const result = compileTemplate(orderTemplate, data, { spec });
      expect(result.escposText).toContain("[init]");
      expect(result.escposText).toContain("[barcode");
    });

    it("returns a lossless escaped byte string that round-trips", () => {
      const result = compileTemplate(orderTemplate, data, { spec });
      expect(result.escposEscape.startsWith("\\x1B\\x40")).toBe(true);
      // No elision: decoding reproduces the exact wire bytes.
      expect(Array.from(fromEscapeString(result.escposEscape))).toEqual(Array.from(result.escpos));
    });
  });

  function result_textOnly() {
    const template: TemplateSchema = {
      rows: [{ heightPercent: 100, cells: [{ widthPercent: 100, element: { type: "text", content: "{{store.name}}" } }] }],
    };
    return compileTemplate(template, data, { spec }).escpos;
  }


  it("elides the bitmap payload in tscText while keeping the bytes in tsc", () => {
    // 16×16 fully dark → 2 bytes per row × 16 = 32 packed bytes of 0xFF.
    const bitmap = toMonochromeBitmap(new Uint8Array(16 * 16), 16, 16);
    const schema: TemplateSchema = {
      rows: [
        {
          heightPercent: 100,
          cells: [{ widthPercent: 100, element: { type: "image", src: bitmapToDescriptor(bitmap) } }],
        },
      ],
    };

    const result = compileTemplate(schema, {}, { spec: { width: 40, height: 20, unit: "mm", dpi: 203 } });

    expect(result.tscText).toContain("<32 bytes of bitmap data>");
    expect(result.tscText).toContain("PRINT 1");
    expect(result.tscText).not.toContain("\uFFFD");
    // The wire stream carries the inverted TSPL pixel bytes (0 = black dot).
    expect(Array.from(result.tsc)).toContain(0x00);
  });
});

describe("device-agnostic templates", () => {
  it("adapts to a different label size without changing the template", () => {
    const small = compileTemplate(orderTemplate, data, { spec: { width: 30, height: 20, unit: "mm", dpi: 203 } });
    const large = compileTemplate(orderTemplate, data, { spec: { width: 120, height: 80, unit: "mm", dpi: 300 } });
    // Both valid, different coordinates
    expect(decode(small.tsc)).toContain("SIZE 30 mm");
    expect(decode(large.tsc)).toContain("SIZE 120 mm");
    expect(small.layout.widthDots).toBe(240);
    expect(large.layout.widthDots).toBe(1417); // 120mm @300dpi
  });

  it("repeats over an array of strings via {{this}}", () => {
    const template: TemplateSchema = {
      rows: [
        {
          heightPercent: 100,
          repeat: "toppings",
          cells: [{ widthPercent: 100, element: { type: "text", content: "- {{this}}" } }],
        },
      ],
    };
    const result = compileTemplate(template, { toppings: ["Cheese", "Pepperoni", "Olives"] }, { spec });
    const tsc = decode(result.tsc);
    expect(tsc).toContain("- Cheese");
    expect(tsc).toContain("- Pepperoni");
    expect(tsc).toContain("- Olives");
    expect(result.layout.cells).toHaveLength(3);
  });

  it("still supports object items by field", () => {
    const template: TemplateSchema = {
      rows: [
        {
          heightPercent: 100,
          repeat: "parts",
          cells: [{ widthPercent: 100, element: { type: "text", content: "{{name}}" } }],
        },
      ],
    };
    const result = compileTemplate(template, { parts: [{ name: "A" }, { name: "B" }] }, { spec });
    const tsc = decode(result.tsc);
    expect(tsc).toContain("A");
    expect(tsc).toContain("B");
  });
});

describe("column element (stacked elements in one cell)", () => {
  // 65×40mm @203dpi = 520×320 dots; padding 2 → the single cell is 2,2 516×316.
  const textY = (tsc: Uint8Array, content: string): number => {
    const str = decode(tsc);
    const m = str.match(new RegExp(`TEXT (\\d+),(\\d+),"[^"]*",\\d+,\\d+,\\d+,"${content}"`));
    expect(m, `no TEXT command for "${content}"`).toBeTruthy();
    return Number(m![2]);
  };

  const column = (items: { heightPercent: number; content: string }[]): TemplateSchema => ({
    rows: [
      {
        heightPercent: 100,
        cells: [
          {
            widthPercent: 100,
            element: {
              type: "column",
              items: items.map((i) => ({
                heightPercent: i.heightPercent,
                element: { type: "text", content: i.content },
              })),
            },
          },
        ],
      },
    ],
  });

  it("stacks items down the cell", () => {
    const result = compileTemplate(column([
      { heightPercent: 50, content: "Top" },
      { heightPercent: 50, content: "Bottom" },
    ]), {}, { spec });

    // Cell runs y=2..318; a 50/50 split puts the second item at the midpoint.
    expect(textY(result.tsc, "Top")).toBe(2);
    expect(textY(result.tsc, "Bottom")).toBe(160);
  });

  it("tiles the cell exactly with no gaps (odd percentages)", () => {
    const result = compileTemplate(column([
      { heightPercent: 33, content: "One" },
      { heightPercent: 33, content: "Two" },
      { heightPercent: 34, content: "Three" },
    ]), {}, { spec });

    // Boundaries round once each: 2, 106, 211, 318 — the last hits the cell bottom.
    expect([textY(result.tsc, "One"), textY(result.tsc, "Two"), textY(result.tsc, "Three")])
      .toEqual([2, 106, 211]);
  });

  it("interpolates placeholders inside items", () => {
    const template: TemplateSchema = {
      rows: [
        {
          heightPercent: 100,
          cells: [
            {
              widthPercent: 100,
              element: {
                type: "column",
                items: [
                  { heightPercent: 100, element: { type: "text", content: "{{store.name}}" } },
                ],
              },
            },
          ],
        },
      ],
    };
    const result = compileTemplate(template, data, { spec });
    // The stack gets the full label height, so it has one row per column item;
    // the interpolated value wraps, hence checking both words.
    const tsc = decode(result.tsc);
    expect(tsc).not.toContain("{{");
    expect(tsc).toContain("Acme");
    expect(tsc).toContain("Store");
  });

  it("resolves item placeholders against a repeat row's item", () => {
    const template: TemplateSchema = {
      rows: [
        {
          heightPercent: 100,
          repeat: "parts",
          cells: [
            {
              widthPercent: 100,
              element: {
                type: "column",
                items: [
                  { heightPercent: 50, element: { type: "text", content: "{{name}}" } },
                  { heightPercent: 50, element: { type: "text", content: "{{sku}}" } },
                ],
              },
            },
          ],
        },
      ],
    };
    const result = compileTemplate(template, { parts: [{ name: "Widget", sku: "W-1" }] }, { spec });
    const tsc = decode(result.tsc);
    expect(tsc).toContain("Widget");
    expect(tsc).toContain("W-1");
  });

  it("nests a column inside a column", () => {
    const template: TemplateSchema = {
      rows: [
        {
          heightPercent: 100,
          cells: [
            {
              widthPercent: 100,
              element: {
                type: "column",
                items: [
                  { heightPercent: 50, element: { type: "text", content: "Head" } },
                  {
                    heightPercent: 50,
                    element: {
                      type: "column",
                      items: [
                        { heightPercent: 50, element: { type: "text", content: "InnerA" } },
                        { heightPercent: 50, element: { type: "text", content: "InnerB" } },
                      ],
                    },
                  },
                ],
              },
            },
          ],
        },
      ],
    };
    const result = compileTemplate(template, {}, { spec });
    // Outer split at 160; the inner column then splits 160..318 at 239.
    expect(textY(result.tsc, "Head")).toBe(2);
    expect(textY(result.tsc, "InnerA")).toBe(160);
    expect(textY(result.tsc, "InnerB")).toBe(239);
  });

  it("throws when item heights don't sum to 100", () => {
    expect(() => compileTemplate(column([
      { heightPercent: 50, content: "A" },
      { heightPercent: 40, content: "B" },
    ]), {}, { spec })).toThrow(/item heights sum to 90/);
  });

  it("throws on an empty column", () => {
    const empty: TemplateSchema = {
      rows: [{ heightPercent: 100, cells: [{ widthPercent: 100, element: { type: "column", items: [] } }] }],
    };
    expect(() => compileTemplate(empty, {}, { spec })).toThrow(/at least one item/);
  });
});
