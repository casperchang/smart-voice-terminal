// Sentence splitting and speech cleanup for the read-aloud panel.
// Display keeps the original text; only what is sent to the TTS is cleaned.

export interface Segment {
  start: number; // offsets into the original text, so the view can highlight in place
  end: number;
  speech: string; // cleaned text for TTS ("" = nothing speakable, skipped)
  cjk: boolean;
}

const CJK_RE = /[㐀-鿿豈-﫿]/;
const MAX_SEGMENT = 300; // Kokoro handles ~510 phonemes; long runs are split at commas

// Sentence end: . ! ? (+ closing quotes/brackets) before whitespace, or CJK 。！？；, or a line break
const BOUNDARY_RE = /[.!?]+["')\]]*(?=\s)|[。！？；]+[」』）"]*|\n+/g;
const SOFT_BREAK_RE = /[,，、;:：]\s*/g;

export function splitSegments(text: string): Segment[] {
  const pieces: [number, number][] = [];
  let last = 0;
  for (const m of text.matchAll(BOUNDARY_RE)) {
    const end = m.index! + m[0].length;
    pieces.push([last, end]);
    last = end;
  }
  if (last < text.length) pieces.push([last, text.length]);

  const out: Segment[] = [];
  for (const [s, e] of pieces) {
    for (const [a, b] of splitLong(text, s, e)) {
      // Trim surrounding whitespace so the highlight hugs the sentence
      let a2 = a;
      let b2 = b;
      while (a2 < b2 && /\s/.test(text[a2])) a2++;
      while (b2 > a2 && /\s/.test(text[b2 - 1])) b2--;
      if (a2 >= b2) continue;
      const raw = text.slice(a2, b2);
      out.push({ start: a2, end: b2, speech: cleanForSpeech(raw), cjk: CJK_RE.test(raw) });
    }
  }
  return out;
}

function splitLong(text: string, s: number, e: number): [number, number][] {
  if (e - s <= MAX_SEGMENT) return [[s, e]];
  const parts: [number, number][] = [];
  let start = s;
  let lastBreak = -1;
  SOFT_BREAK_RE.lastIndex = 0;
  const chunk = text.slice(s, e);
  for (const m of chunk.matchAll(SOFT_BREAK_RE)) {
    const at = s + m.index! + m[0].length;
    if (at - start > MAX_SEGMENT && lastBreak > start) {
      parts.push([start, lastBreak]);
      start = lastBreak;
    }
    lastBreak = at;
  }
  // Still too long (no commas): hard-split at spaces, or at the limit for CJK
  while (e - start > MAX_SEGMENT) {
    let cut = text.lastIndexOf(" ", start + MAX_SEGMENT);
    if (cut <= start) cut = start + MAX_SEGMENT;
    parts.push([start, cut]);
    start = cut;
  }
  parts.push([start, e]);
  return parts;
}

// Turn terminal / markdown text into something pleasant to listen to
export function cleanForSpeech(s: string): string {
  let t = s
    .replace(/https?:\/\/\S+/g, " link ")
    .replace(/```\w*/g, " ")
    .replace(/->|=>|→/g, " to ")
    .replace(/[`*#>|]+/g, " ") // markdown emphasis, headings, quotes, table pipes
    .replace(/^\s*(?:[-+•●○◦▪]|\d+[.)])\s+/, "") // list bullets / numbering
    .replace(/[─━│┃┌┐└┘├┤┬┴┼═║╭╮╯╰⎿⏺✻✶✢·…]+/g, " ") // box drawing & TUI glyphs
    .replace(/(\w)_(?=\w)/g, "$1 ") // snake_case -> snake case
    .replace(/\s+/g, " ")
    .trim();
  // Nothing speakable (just symbols or numbers-free punctuation)
  if (!/[\p{L}\p{N}]/u.test(t)) t = "";
  return t;
}
