/** Approximate terminal cells, not a font/render acceptance test. Never split graphemes. */
const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });
function cells(cluster: string): number {
  if (/^[\p{Mark}\p{Cf}]+$/u.test(cluster)) return 0;
  return /[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}\u2329-\u232a\u2e80-\ua4cf\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6]/u.test(cluster) ? 2 : 1;
}
export function terminalWidth(text: string): number {
  return [...segmenter.segment(text)].reduce((total, part) => total + cells(part.segment), 0);
}
export function fitTerminalLine(text: string, width: number): string {
  const plain = text.replace(/[\r\n\t]/g, " ");
  if (terminalWidth(plain) <= width) return plain;
  let result = "", used = 0;
  for (const { segment } of segmenter.segment(plain)) {
    const size = cells(segment); if (used + size > Math.max(0, width - 1)) break;
    result += segment; used += size;
  }
  return width > 0 ? `${result}…` : "";
}
/** Help prose only: command syntax and provider text never pass through this wrapper. */
export function wrapTerminalText(text: string, width: number): string {
  if (!Number.isFinite(width) || width < 4) return text;
  const lines: string[] = []; let line = "";
  for (const word of text.split(/\s+/u)) {
    if (line && terminalWidth(`${line} ${word}`) > width) { lines.push(line); line = ""; }
    if (terminalWidth(word) <= width) { line += `${line ? " " : ""}${word}`; continue; }
    for (const { segment } of segmenter.segment(word)) {
      if (terminalWidth(line + segment) > width && line) { lines.push(line); line = ""; }
      line += segment;
    }
  }
  if (line) lines.push(line);
  return lines.join("\n");
}

/** Cells of a text as a terminal counts them, sign by sign: marks and direction signs take none, spacing marks take one. */
const signCells = (text: string): number =>
  Array.from(text).reduce((sum, sign) => sum + (/[\p{Mn}\p{Me}\p{Cf}]/u.test(sign) ? 0 : /\p{Mc}/u.test(sign) ? 1 : cells(sign)), 0);
const NO_SPACES = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303f\uff01-\uff60]/u;
const CLOSES = /^[、。，．；：！？）」』】〉》ーぁぃぅぇぉっゃゅょァィゥェォッャュョ)\].,;:!?…]/u;
const OPENS = /[（「『【〈《([]$/u;
/** Where a word may be parted: only next to a sign of a script without spaces, and never so that its punctuation stands alone. */
function parts(word: string): string[] {
  const out: string[] = [];
  for (const { segment } of segmenter.segment(word)) {
    const last = out.at(-1);
    if (last === undefined || CLOSES.test(segment) || OPENS.test(last)
      || !(NO_SPACES.test(segment) || NO_SPACES.test([...last].at(-1)!))) out.push((out.pop() ?? "") + segment);
    else out.push(segment);
  }
  return out;
}
const WORD = /(\s*)((?<![\w-])[\u2066-\u2069]*--[a-z-]+ (?! )\S+|(?:(?!(?<![\w-])[\u2066-\u2069]*--[a-z-]+ (?! )\S)\S)+)/gu;
/**
 * Our own sentences at the width of the screen. A value, an id or a command option with its value is never parted: when it
 * is wider than the screen it stands on a line of its own. Without a width the text stays as it is.
 */
export function wrapWords(text: string, width?: number): string {
  if (!width || width < 20) return text;
  return text.split("\n").map(whole => {
    const lead = /^ *(?:- )?/.exec(whole)![0], hang = " ".repeat(lead.length);
    const lines: string[] = [];
    let line = lead, empty = true;
    // An option and its value are copied together, also where the sentence has no space before the option.
    for (const [, space, word] of whole.slice(lead.length).matchAll(WORD)) {
      for (const [i, part] of parts(word!).entries()) {
        const gap = i || empty ? "" : space;
        if (!empty && signCells(line + gap + part) > width) { lines.push(line); line = hang + part; } else line += gap + part;
        empty = false;
      }
    }
    return [...lines, line].join("\n");
  }).join("\n");
}
/** Columns of a stream that is a screen, without the cells another sign takes; undefined for a pipe or a file. */
export const screenWidth = (stream: { isTTY?: boolean; columns?: number }, taken = 0): number | undefined =>
  stream.isTTY && stream.columns ? stream.columns - taken : undefined;
