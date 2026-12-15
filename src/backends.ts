// Servers that can run the refinement LLM.

export type BackendId = "vllm" | "local" | "rtx5080";

export type Backend = {
  id: BackendId;
  label: string;
  url: string;
  /** "openai": vLLM's /v1 API; "ollama": Ollama's native API */
  api: "openai" | "ollama";
  /** localStorage key of the model chosen for this server */
  modelKey: string;
  /** Models to pick when nothing was chosen yet, best first */
  preferred: string[];
  /** Context window to load the model with (Ollama; undefined: the server's default) */
  numCtx?: number;
  /** Give up on a refinement after this long and try the next server (undefined: wait) */
  refineTimeoutMs?: number;
};

// Measured 2026-12-15 on 24 dictated phrases: words right, median time per refinement.

/** The vLLM server Hermes uses: always loaded, so no waiting for the model. 24/24, 0.44 s. */
export const VLLM: Backend = {
  id: "vllm",
  label: "This machine, vLLM",
  url: "http://127.0.0.1:8000",
  api: "openai",
  modelKey: "vllmModel",
  preferred: ["local-brain"], // Qwen3.6-35B-A3B FP8
  refineTimeoutMs: 10_000,
};

/** 24/24, 0.88 s, plus about 6 s to load the model after 30 idle minutes. */
export const LOCAL: Backend = {
  id: "local",
  label: "This machine, Ollama",
  url: "http://127.0.0.1:11434",
  api: "ollama",
  modelKey: "ollamaModel",
  preferred: ["qwen3.6:latest", "qwen2.5:7b"],
};

// Address of the other machine, from .env.local (see .env.example)
const RTX5080_URL: string | undefined = import.meta.env.VITE_RTX5080_URL;

/** Only offered when its address is set, and only used when chosen by hand: qwen3.6 doesn't
 *  fit in its 16 GB (1.3-2.0 s), and the faster qwen3.5:9b (0.24 s) gets 23/24, changing a
 *  correct word. */
export const RTX5080: Backend = {
  id: "rtx5080",
  label: "RTX 5080, Ollama",
  url: RTX5080_URL ?? "",
  api: "ollama",
  modelKey: "ollamaModel.rtx5080",
  preferred: ["qwen3.6:latest", "qwen3.5:9b"],
  numCtx: 8192,
  refineTimeoutMs: 10_000,
};

export const BACKENDS: Backend[] = [VLLM, LOCAL, ...(RTX5080_URL ? [RTX5080] : [])];

/** `first`, then the servers on this machine in order of preference */
export const withFallbacks = (first: Backend): Backend[] => [
  first,
  ...[VLLM, LOCAL].filter((b) => b !== first),
];

const PROBE_TIMEOUT_MS = 2500;

/** Readable names for models that vLLM serves under an alias, by the model it really loaded */
const VLLM_LABELS: Record<string, string> = {
  "Qwen3.6-35B-A3B-FP8": "Qwen 3.6 35B (vLLM)",
};
const aliasLabels = new Map<string, string>();

/** Name to show for a model. Requests still use its id. */
export const modelLabel = (model: string): string => aliasLabels.get(model) ?? model;

/** Names of the available models. Throws if the server doesn't answer in time (a hung
 *  machine still accepts connections, so the timeout matters) or has no models. */
export async function probeBackend(backend: Backend): Promise<string[]> {
  const openai = backend.api === "openai";
  let res: Response;
  try {
    res = await fetch(`${backend.url}${openai ? "/v1/models" : "/api/tags"}`, {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
  } catch {
    throw new Error("not reachable");
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  const names: string[] = openai
    ? (data.data || []).map((m: { id: string; root?: string }) => {
        // "root" is the loaded model's path, so the label stays true if the alias is repointed
        const real = m.root?.split("/").filter(Boolean).pop();
        if (real) aliasLabels.set(m.id, VLLM_LABELS[real] ?? `${real} (vLLM)`);
        return m.id;
      })
    : (data.models || []).map((m: { name: string }) => m.name);
  if (!names.length) throw new Error("no models installed");
  return names;
}
