// Turn whisper segments into readable text. Whisper splits speech at pauses, one
// segment per line; for Chinese those pauses are where commas belong, since the
// language has no spaces to separate clauses.

// Han ideographs + Japanese kana (Hangul is left alone: Korean uses spaces)
const CJK = "\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff\\u3040-\\u30ff";
const CJK_RE = new RegExp(`[${CJK}]`);
const FULLWIDTH_PUNCT = "，。！？；：、…「」『』（）《》〈〉【】";
const ANY_END_PUNCT = /[.,!?;:，。！？；：、…」』）》】]$/;

const isCJK = (ch: string | undefined) => !!ch && CJK_RE.test(ch);

export const hasCJK = (text: string) => CJK_RE.test(text);

/** Normalize spacing and punctuation in mixed Chinese/English text. Idempotent. */
export function normalizeCJK(text: string): string {
  let t = text;
  // Half-width punctuation touching Chinese -> full-width ("我使用你,cloud" -> "我使用你，cloud")
  const toFull: Record<string, string> = { ",": "，", "?": "？", "!": "！", ";": "；", ":": "：" };
  t = t.replace(new RegExp(`([${CJK}])\\s*([,?!;:])`, "g"), (_, c, p) => c + toFull[p]);
  t = t.replace(new RegExp(`([,?!;:])\\s*(?=[${CJK}])`, "g"), (_, p) => toFull[p]);
  // A period after Chinese is a sentence end, but keep things like "v1.2" / "App.tsx"
  t = t.replace(new RegExp(`([${CJK}])\\.(?=\\s|$|[${CJK}])\\s*`, "g"), "$1。");
  // One space between Chinese and Latin letters/digits ("用Python做" -> "用 Python 做")
  t = t.replace(new RegExp(`([${CJK}])([A-Za-z0-9])`, "g"), "$1 $2");
  t = t.replace(new RegExp(`([A-Za-z0-9%])([${CJK}])`, "g"), "$1 $2");
  // No spaces around full-width punctuation
  t = t.replace(new RegExp(`\\s*([${FULLWIDTH_PUNCT}])\\s*`, "g"), "$1");
  // Collapse repeated full-width commas ("，，") left by the steps above
  t = t.replace(/，{2,}/g, "，");
  return t.replace(/[ \t]{2,}/g, " ").trim();
}

/** Join newline-separated whisper segments with punctuation that fits the language. */
export function formatTranscript(raw: string): string {
  const segments = raw
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length === 0) return "";

  let out = segments[0];
  for (const seg of segments.slice(1)) {
    const prevChar = out[out.length - 1];
    const nextChar = seg[0];
    const chinese = isCJK(prevChar) || isCJK(nextChar);
    let sep: string;
    if (ANY_END_PUNCT.test(out)) sep = chinese ? "" : " ";
    else sep = chinese ? "，" : " ";
    out += sep + seg;
  }

  // Close a Chinese passage with a full stop if whisper left it open
  if (isCJK(out[out.length - 1])) out += "。";

  return hasCJK(out) ? normalizeCJK(out) : out;
}
