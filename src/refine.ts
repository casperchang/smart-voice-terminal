// LLM refinement of speech-to-text drafts: minimal-edit correction via vLLM or Ollama.

import type { Backend } from "./backends";

const KEEP_ALIVE = "30m";

const SYSTEM_PROMPT = `You fix speech-to-text (STT) transcripts in a developer's voice terminal.
The user dictates either a shell command or a message (often to an AI coding assistant running in the terminal).

Make the SMALLEST possible correction:
- If the draft is already correct, output it EXACTLY as given, character for character.
- Only fix words that were clearly misheard, especially command names, flags, file names, paths and identifiers that appear in the terminal context.
- Only swap in a term from the terminal context if it SOUNDS like the heard word ("get" -> "git", "Cloud Code" -> "Claude Code"). Never replace a word with an unrelated term just because it appears in the context.
- The user's vocabulary list gives the correct spelling of names they use; prefer it for words that sound similar.
- If you are not sure what a word should be, leave it exactly as it is.
- Remove accidental immediate repetitions of the same phrase (e.g. "test it again test it again" -> "test it again"; "我想知道。我想知道你目前" -> "我想知道你目前").
- Keep the user's wording, word order, tense, punctuation, capitalization and language. Never rephrase, shorten, summarize, translate or answer the text.
- Do not turn a spoken description into a command; only fix recognition errors.

Chinese text:
- Keep every Chinese character as spoken; never convert between Traditional and Simplified.
- The draft's punctuation comes from pauses in speech and is unreliable: re-punctuate it. Use ， between clauses of the same sentence, 。 only where a sentence really ends, ？ for questions, 、 for lists. Always full-width.
- Punctuation is the only thing you may change freely; the words themselves follow the minimal-edit rules above.
- Keep one space between Chinese and English words or numbers.

Output only the corrected text: no explanations, quotes or code fences.`;

// Few-shot pairs: [terminal context, draft, expected output]
const EXAMPLES: [string, string, string][] = [
  [
    "user@dev:~/proj$ ls\nREADME.md  src  package.json",
    "Tell me, what did you see?",
    "Tell me, what did you see?",
  ],
  [
    "user@dev:~/proj$ git status\nOn branch main\nmodified:   src/App.tsx",
    "get status",
    "git status",
  ],
  [
    "user@dev:~/proj$ ls src\nApp.tsx  App.css  main.tsx",
    "open app dot tsx and explain the use effect hook",
    "open App.tsx and explain the useEffect hook",
  ],
  [
    "user@dev:~/proj$ git log --oneline\n3f2a1b fix login bug",
    "我剛剛改了登入的 Bug。你可以幫我看一下 Get Log 嗎。然後告訴我。下一步要做什麼。",
    "我剛剛改了登入的 Bug，你可以幫我看一下 git log 嗎？然後告訴我下一步要做什麼。",
  ],
  [
    "user@dev:~/proj$ npm run tauri dev\n  VITE v8.3.0  ready in 94 ms",
    "Can you check why the build is slow? Can you check why the build is slow?",
    "Can you check why the build is slow?",
  ],
];

const userTurn = (context: string, draft: string, vocabulary: string[] = []) =>
  `Terminal context:\n"""\n${context || "(empty)"}\n"""\n\n` +
  (vocabulary.length ? `User's vocabulary (correct spellings): ${vocabulary.join(", ")}\n\n` : "") +
  `STT draft:\n${draft}`;

export function buildRefineRequest(model: string, draft: string, context: string, vocabulary: string[] = [], numCtx?: number) {
  const messages = [{ role: "system", content: SYSTEM_PROMPT }];
  for (const [ctx, input, output] of EXAMPLES) {
    messages.push({ role: "user", content: userTurn(ctx, input) });
    messages.push({ role: "assistant", content: output });
  }
  messages.push({ role: "user", content: userTurn(context, draft, vocabulary) });

  return {
    model,
    messages,
    stream: false,
    // Reasoning models (e.g. qwen3.x) would otherwise think first; this task doesn't need it
    think: false,
    keep_alive: KEEP_ALIVE,
    options: { temperature: 0, ...(numCtx ? { num_ctx: numCtx } : {}) },
  };
}

export function cleanLLMOutput(raw: string): string {
  // Remove <think>...</think> reasoning tags if present
  let cleaned = raw.replace(/<think>[\s\S]*?<\/think>/g, "").trim();

  // Strip markdown code fences if wrapped in ```bash ... ```
  if (cleaned.startsWith("```")) {
    cleaned = cleaned.replace(/^```[a-zA-Z]*\n?/, "").replace(/\n?```$/, "").trim();
  }

  // Strip surrounding quotes
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'"))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  return cleaned;
}

/** Load the model (no generation) so the next refinement doesn't wait for it. Best effort. */
export function preloadModel(backend: Backend, model: string) {
  if (backend.api === "openai") return; // vLLM always has its model loaded
  fetch(`${backend.url}/api/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    // Same num_ctx as the refinement: a different one would make Ollama load it again
    body: JSON.stringify({
      model,
      keep_alive: KEEP_ALIVE,
      ...(backend.numCtx ? { options: { num_ctx: backend.numCtx } } : {}),
    }),
    signal: AbortSignal.timeout(120_000),
  }).catch(() => {});
}

export async function refineDraft(
  backend: Backend,
  model: string,
  draft: string,
  context: string,
  vocabulary: string[] = [],
): Promise<string> {
  const request = buildRefineRequest(model, draft, context, vocabulary, backend.numCtx);
  const openai = backend.api === "openai";
  const response = await fetch(`${backend.url}${openai ? "/v1/chat/completions" : "/api/chat"}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(
      openai
        ? {
            model,
            messages: request.messages,
            temperature: 0,
            chat_template_kwargs: { enable_thinking: false },
          }
        : request,
    ),
    signal: backend.refineTimeoutMs ? AbortSignal.timeout(backend.refineTimeoutMs) : undefined,
  });
  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    const detail = errorData.error?.message ?? errorData.error;
    throw new Error(detail || `HTTP ${response.status}: ${response.statusText}`);
  }
  const data = await response.json();
  return cleanLLMOutput((openai ? data.choices?.[0]?.message?.content : data.message?.content) || "") || draft;
}

export type DiffToken = { text: string; kind: "same" | "added" | "removed" };

// Tokens for diffing: each Chinese/Japanese character on its own (they have no
// spaces), Latin words/paths as one token, whitespace and punctuation separately.
const TOKEN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff]|[A-Za-z0-9_./\-]+|\s+|[^]/gu;

// Past this many LCS cells the diff is skipped (caller shows the text as a whole)
const MAX_DIFF_CELLS = 4_000_000;

// Token-level diff (LCS) of `before` -> `after`, or null if the texts are too long.
// Whitespace-only differences count as "same".
export function diffWords(before: string, after: string): DiffToken[] | null {
  const a = before.match(TOKEN_RE) || [];
  const b = after.match(TOKEN_RE) || [];
  if ((a.length + 1) * (b.length + 1) > MAX_DIFF_CELLS) return null;
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const isSpace = (t: string) => /^\s+$/.test(t);
  const out: DiffToken[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      out.push({ text: b[j], kind: "same" });
      i++;
      j++;
    } else if (i < a.length && (j >= b.length || dp[i + 1][j] >= dp[i][j + 1])) {
      out.push({ text: a[i], kind: "removed" });
      i++;
    } else {
      out.push({ text: b[j], kind: isSpace(b[j]) ? "same" : "added" });
      j++;
    }
  }
  // Merge neighbours of the same kind so a changed phrase renders as one highlight
  const merged: DiffToken[] = [];
  for (const t of out) {
    const last = merged[merged.length - 1];
    if (last && last.kind === t.kind) last.text += t.text;
    else merged.push({ ...t });
  }
  // A removed run that is only whitespace isn't worth showing
  return merged.filter((t) => !(t.kind === "removed" && isSpace(t.text)));
}
