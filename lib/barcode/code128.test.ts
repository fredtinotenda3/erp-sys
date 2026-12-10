import { describe, expect, it } from "vitest";
import { code128Modules, code128Svg, code128Values } from "./code128";

describe("Code 128 (set B)", () => {
  it("encodes with the right start, checksum and stop", () => {
    // "PJJ123C": (104 + 48 + 2*42 + 3*42 + 4*17 + 5*18 + 6*19 + 7*35) mod 103 = 55.
    expect(code128Values("PJJ123C")).toEqual([104, 48, 42, 42, 17, 18, 19, 35, 55, 106]);
    // Every symbol is 11 modules; stop is 13; total = 11 * (n + 2) + 13.
    expect(code128Modules("A-01").reduce((s, w) => s + w, 0)).toBe(11 * 6 + 13);
  });
  it("draws an SVG and refuses what it can't encode", () => {
    const svg = code128Svg("A-01");
    expect(svg).toMatch(/^<svg/);
    expect(svg).toContain(">A-01</text>");
    expect(code128Svg("<x>", { showText: true })).toContain("&lt;x&gt;");
    expect(() => code128Values("")).toThrow();
    expect(() => code128Values("é")).toThrow(/can't be encoded/);
  });
});
