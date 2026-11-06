// Sentence splitting and speech cleanup for the read-aloud panel.
// Display keeps the original text; only what is sent to the TTS is cleaned.

export interface Segment {
  start: number; // offsets into the original text, so the view can highlight in place
  end: number;
  speech: string; // cleaned text for TTS ("" = nothing speakable, skipped)
  cjk: boolean;
  // Highlight unit: a list item is one group (read as one piece, even with several
  // sentences); in ordinary paragraphs each sentence is its own group
  group: number;
}

const CJK_RE = /[㐀-鿿豈-﫿]/;
const MAX_SEGMENT = 300; // Kokoro handles ~510 phonemes; long runs are split at commas

// Sentence end: . ! ? (+ closing quotes/brackets) before whitespace, or CJK 。！？；
const SENTENCE_RE = /[.!?]+["')\]]*(?=\s)|[。！？；]+[」』）"]*/g;
const LIST_ITEM_RE = /^\s*(?:[-+*•●○◦▪]|\d+[.)])\s/;
const SOFT_BREAK_RE = /[,，、;:：]\s*/g;

// A line that starts a new block: list item, heading, quote, table row, TUI glyph, code fence
const BLOCK_START_RE = /^\s*(?:[-+*•●○◦▪]\s|\d+[.)]\s|#|>|\||```|[─━│┃┌└├╭╰⎿⏺✻✶✢])/;

// Terminal output (e.g. an agent's reply) is hard-wrapped at the terminal width, so one
// sentence spans several lines. A newline is a sentence break only if it isn't such a wrap.
function isHardBreak(text: string, nl: number, wrapWidth: number): boolean {
  const lineStart = text.lastIndexOf("\n", nl - 1) + 1;
  const prevLine = text.slice(lineStart, nl).trimEnd();
  const nextEnd = text.indexOf("\n", nl + 1);
  const nextLine = text.slice(nl + 1, nextEnd === -1 ? text.length : nextEnd);
  if (!wrapWidth) return true; // lines too short to have been wrapped: every newline is real
  if (!prevLine.trim() || !nextLine.trim()) return true; // blank line = paragraph break
  if (BLOCK_START_RE.test(nextLine)) return true;
  if (/[:：]$/.test(prevLine)) return true; // "Options:" heading line
  // A line that stops well short of the wrap width ended on purpose
  if (displayWidth(prevLine) < wrapWidth * 0.6) return true;
  return false;
}

// Terminal columns: CJK / full-width characters take two
const WIDE_RE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/g;
function displayWidth(s: string): number {
  return s.length + (s.match(WIDE_RE)?.length ?? 0);
}

export function splitSegments(text: string): Segment[] {
  // Longest line approximates the terminal width the text was wrapped at (only meaningful
  // when lines are long enough to have been wrapped at all)
  const lines = text.split("\n");
  const longest = Math.max(0, ...lines.map((l) => displayWidth(l.trimEnd())));
  const wrapWidth = lines.length >= 3 && longest >= 60 ? longest : 0;

  // 1. Blocks: split at real line breaks only (wrapped lines stay together)
  const blocks: [number, number][] = [];
  let last = 0;
  for (let nl = text.indexOf("\n"); nl !== -1; nl = text.indexOf("\n", nl + 1)) {
    if (!isHardBreak(text, nl, wrapWidth)) continue;
    blocks.push([last, nl]);
    last = nl + 1;
  }
  blocks.push([last, text.length]);

  // 2. Sentences inside each block; Kokoro gets one sentence at a time
  const out: Segment[] = [];
  let group = -1;
  for (const [bs, be] of blocks) {
    const marker = text.slice(bs, be).match(LIST_ITEM_RE);
    const isListItem = !!marker;
    // Scan for sentence ends after the list marker, so "1." isn't a sentence of its own
    const scanFrom = bs + (marker ? marker[0].length : 0);
    let newGroup = true;
    const pieces: [number, number][] = [];
    let p = bs;
    for (const m of text.slice(scanFrom, be).matchAll(SENTENCE_RE)) {
      const end = scanFrom + m.index! + m[0].length;
      pieces.push([p, end]);
      p = end;
    }
    if (p < be) pieces.push([p, be]);
    for (const [s, e] of pieces) {
      for (const [a, b] of splitLong(text, s, e)) {
        // Trim surrounding whitespace so the highlight hugs the text
        let a2 = a;
        let b2 = b;
        while (a2 < b2 && /\s/.test(text[a2])) a2++;
        while (b2 > a2 && /\s/.test(text[b2 - 1])) b2--;
        if (a2 >= b2) continue;
        if (newGroup || !isListItem) group++;
        newGroup = false;
        const raw = text.slice(a2, b2);
        out.push({ start: a2, end: b2, speech: cleanForSpeech(raw), cjk: CJK_RE.test(raw), group });
      }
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
    // A wrap joined inside Chinese leaves a space mid-word ("朗 讀"): drop it
    .replace(/([\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]) (?=[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef])/g, "$1")
    .trim();
  // Nothing speakable (just symbols or numbers-free punctuation)
  if (!/[\p{L}\p{N}]/u.test(t)) t = "";
  return t;
}
