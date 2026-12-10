// Code 128 (code set B) barcode as SVG, rendered in code -- no third-party service, works offline, prints
// crisply at any size. Code set B covers printable ASCII (32..126), which is what location codes, SKUs and lot
// numbers use. Readable by any keyboard-wedge scanner, which "types" the decoded text into the focused field.

// Bar/space widths (in modules) for symbol values 0..106; 106 is STOP (7 elements, 13 modules).
const PATTERNS = [
  "212222", "222122", "222221", "121223", "121322", "131222", "122213", "122312", "132212", "221213",
  "221312", "231212", "112232", "122132", "122231", "113222", "123122", "123221", "223211", "221132",
  "221231", "213212", "223112", "312131", "311222", "321122", "321221", "312212", "322112", "322211",
  "212123", "212321", "232121", "111323", "131123", "131321", "112313", "132113", "132311", "211313",
  "231113", "231311", "112133", "112331", "132131", "113123", "113321", "133121", "313121", "211331",
  "231131", "213113", "213311", "213131", "311123", "311321", "331121", "312113", "312311", "332111",
  "314111", "221411", "431111", "111224", "111422", "121124", "121421", "141122", "141221", "112214",
  "112412", "122114", "122411", "142112", "142211", "241211", "221114", "413111", "241112", "134111",
  "111242", "121142", "121241", "114212", "124112", "124211", "411212", "421112", "421211", "212141",
  "214121", "412121", "111143", "111341", "131141", "114113", "114311", "411113", "411311", "113141",
  "114131", "311141", "411131", "211412", "211214", "211232", "2331112",
];
const START_B = 104;
const STOP = 106;

/** Symbol values for `text` in code set B, with start, checksum and stop. Throws on characters outside 32..126. */
export function code128Values(text: string): number[] {
  if (text.length === 0) throw new Error("Nothing to encode");
  if (text.length > 80) throw new Error("Too long for a label barcode (80 characters at most)");
  const data = [...text].map((ch) => {
    const c = ch.charCodeAt(0);
    if (c < 32 || c > 126) throw new Error(`"${ch}" can't be encoded in a Code 128 label`);
    return c - 32;
  });
  const check = data.reduce((s, v, i) => s + v * (i + 1), START_B) % 103;
  return [START_B, ...data, check, STOP];
}

/** Bar widths in modules, alternating bar / space, starting with a bar. */
export function code128Modules(text: string): number[] {
  return code128Values(text).flatMap((v) => [...PATTERNS[v]!].map(Number));
}

/** An SVG of the barcode with a 10-module quiet zone on each side and, optionally, the text under it. */
export function code128Svg(text: string, opts: { moduleWidth?: number; height?: number; showText?: boolean } = {}): string {
  const mw = opts.moduleWidth ?? 2;
  const h = opts.height ?? 60;
  const quiet = 10 * mw;
  const textH = opts.showText === false ? 0 : 16;
  let x = quiet;
  const rects: string[] = [];
  code128Modules(text).forEach((w, i) => {
    if (i % 2 === 0) rects.push(`<rect x="${x}" y="0" width="${w * mw}" height="${h}"/>`);
    x += w * mw;
  });
  const width = x + quiet;
  const esc = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const label = textH ? `<text x="${width / 2}" y="${h + 13}" text-anchor="middle" font-family="monospace" font-size="12" fill="#000">${esc}</text>` : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${h + textH}" width="${width}" height="${h + textH}" role="img" aria-label="Barcode ${esc}"><rect width="100%" height="100%" fill="#fff"/><g fill="#000">${rects.join("")}</g>${label}</svg>`;
}
