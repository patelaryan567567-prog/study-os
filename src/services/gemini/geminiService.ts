/**
 * Client-side StudyOS AI service — proxies all Gemini calls (including streaming)
 * through the backend API routes (/api/gemini/*).
 */

export interface ChatMessage {
  role: "user" | "model";
  text: string;
  /** images attached to this user turn (base64, no data-url prefix) */
  images?: ImageAttachment[];
}

export interface ImageAttachment {
  mime: string; // e.g. image/jpeg
  /** base64 data without the data-url prefix */
  data: string;
  name?: string;
}

export interface AskOptions {
  /** study context injected as system instruction */
  systemContext?: string;
  history?: ChatMessage[];
  temperature?: number;
  /** images for this turn — Gemini reads them (OCR/diagrams/handwriting) */
  images?: ImageAttachment[];
  /** optional AbortSignal so the caller can cancel a running request (Stop button) */
  signal?: AbortSignal;
}

const REQUEST_TIMEOUT_MS = 65_000;
const VERIFY_TIMEOUT_MS = 22_000;
export const USER_GEMINI_KEY_STORAGE = "studyos_user_gemini_api_key_v1";
const API_KEY_HEADER = "x-gemini-api-key";

/** Read the user's own Gemini API key from local browser storage only. */
export function getUserApiKey(): string {
  try {
    return (localStorage.getItem(USER_GEMINI_KEY_STORAGE) || "").trim();
  } catch {
    return "";
  }
}

/** Save the user's own Gemini API key locally (never synced to Firestore/server). */
export function setUserApiKey(key: string): void {
  const cleaned = key.trim();
  if (!cleaned) {
    clearUserApiKey();
    return;
  }
  localStorage.setItem(USER_GEMINI_KEY_STORAGE, cleaned);
}

/** Remove the user's saved Gemini API key from this browser. */
export function clearUserApiKey(): void {
  try {
    localStorage.removeItem(USER_GEMINI_KEY_STORAGE);
  } catch {}
}

/** Return a masked display version of an API key (e.g. AIza••••••wxyz). */
export function maskApiKey(key: string): string {
  const k = key.trim();
  if (k.length <= 8) return "•".repeat(Math.max(4, k.length));
  return `${k.slice(0, 4)}••••••${k.slice(-4)}`;
}

function buildAuthHeaders(extra?: Record<string, string>, overrideKey?: string): Record<string, string> {
  const headers: Record<string, string> = { ...(extra || {}) };
  const key = (overrideKey ?? getUserApiKey()).trim();
  if (key) headers[API_KEY_HEADER] = key;
  return headers;
}

export class MissingApiKeyError extends Error {
  constructor(message = "Please add your own Gemini API key to use StudyOS AI.") {
    super(message);
    this.name = "MissingApiKeyError";
  }
}

function createAbortError(message = "Request aborted."): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

function buildRequestBody(prompt: string, opts: AskOptions) {
  return JSON.stringify({
    prompt,
    systemContext: opts.systemContext,
    history: (opts.history || [])
      .filter((m) => m.text)
      .map((m) => ({
        role: m.role === "model" ? "model" : "user",
        text: m.text,
      })),
    images: (opts.images || []).map((img) => ({
      mime: img.mime,
      data: img.data,
      name: img.name,
    })),
  });
}

function mergeSignals(
  externalSignal?: AbortSignal,
  timeoutMs = REQUEST_TIMEOUT_MS,
): { signal: AbortSignal; cleanup: () => void; didTimeout: () => boolean } {
  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const onExternalAbort = () => {
    controller.abort();
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    },
    didTimeout: () => timedOut,
  };
}

/** Check whether this user has configured their own Gemini API key. */
export async function checkGeminiStatus(): Promise<boolean> {
  const key = getUserApiKey();
  if (!key) return false;
  try {
    const res = await fetch("/api/gemini/status", {
      cache: "no-store",
      headers: buildAuthHeaders(),
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { configured?: boolean };
    return Boolean(data.configured);
  } catch {
    // Still treat locally saved key as present if the status check hiccups
    return Boolean(key);
  }
}

/** Verify a user-supplied Gemini API key against the server proxy without storing it server-side. */
export async function verifyUserApiKey(
  candidateKey?: string,
): Promise<{ ok: boolean; error?: string }> {
  const key = (candidateKey ?? getUserApiKey()).trim();
  if (!key || key.length < 10 || /\s/.test(key)) {
    return { ok: false, error: "Please enter a valid Gemini API key (no spaces)." };
  }
  const { signal, cleanup, didTimeout } = mergeSignals(undefined, VERIFY_TIMEOUT_MS);
  try {
    const res = await fetch("/api/gemini/verify", {
      method: "POST",
      headers: buildAuthHeaders({ "Content-Type": "application/json" }, key),
      signal,
    });
    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
    if (!res.ok || !data.ok) {
      return {
        ok: false,
        error: data.error || "Could not verify this Gemini API key. Please check it and try again.",
      };
    }
    return { ok: true };
  } catch {
    if (didTimeout()) {
      return { ok: false, error: "Verification timed out. Please try again." };
    }
    return { ok: false, error: "Cannot reach the server to verify your API key." };
  } finally {
    cleanup();
  }
}

/** True when the user has saved their own Gemini API key in this browser. */
export function hasApiKey(): boolean {
  return Boolean(getUserApiKey());
}

/**
 * Send a chat turn to Gemini via the server using the user's own API key. Returns the reply text.
 */
export async function askGemini(
  prompt: string,
  opts: AskOptions = {},
): Promise<string> {
  if (!getUserApiKey()) {
    throw new MissingApiKeyError();
  }
  const { signal, cleanup, didTimeout } = mergeSignals(opts.signal);
  try {
    const response = await fetch("/api/gemini/generate", {
      method: "POST",
      headers: buildAuthHeaders({ "Content-Type": "application/json" }),
      body: buildRequestBody(prompt, opts),
      signal,
    });

    const data = (await response.json().catch(() => ({}))) as {
      text?: string;
      error?: string;
    };

    if (response.status === 401) {
      throw new MissingApiKeyError(data.error);
    }

    if (!response.ok) {
      throw new Error(
        data.error || "StudyOS AI could not complete this request.",
      );
    }

    const text = data.text?.trim() || "";
    if (!text) {
      throw new Error("Empty response from Gemini.");
    }
    return text;
  } catch (err: unknown) {
    if (opts.signal?.aborted) {
      throw createAbortError("Request aborted.");
    }
    if (didTimeout()) {
      throw new Error(
        "Gemini took too long to reply. Please try again with a shorter question.",
      );
    }
    if (err instanceof Error) throw err;
    throw new Error("Cannot reach StudyOS AI — check your internet connection.");
  } finally {
    cleanup();
  }
}

/**
 * Send a chat turn to Gemini via the server SSE endpoint using the user's own API key.
 */
export async function askGeminiStream(
  prompt: string,
  opts: AskOptions = {},
  onChunk?: (fullText: string) => void,
): Promise<string> {
  if (!getUserApiKey()) {
    throw new MissingApiKeyError();
  }
  const { signal, cleanup, didTimeout } = mergeSignals(opts.signal);
  try {
    const response = await fetch("/api/gemini/stream", {
      method: "POST",
      headers: buildAuthHeaders({ "Content-Type": "application/json" }),
      body: buildRequestBody(prompt, opts),
      signal,
    });

    if (response.status === 401) {
      const data = (await response.json().catch(() => ({}))) as { error?: string };
      throw new MissingApiKeyError(data.error);
    }

    if (!response.ok) {
      const data = (await response.json().catch(() => ({}))) as {
        error?: string;
      };
      throw new Error(
        data.error || "StudyOS AI could not complete this request.",
      );
    }

    if (!response.body) {
      throw new Error("Streaming response is unavailable.");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let fullText = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith("data:")) continue;
        const jsonStr = line.slice(5).trim();
        if (!jsonStr) continue;

        let payload: { delta?: string; done?: boolean; error?: string };
        try {
          payload = JSON.parse(jsonStr) as {
            delta?: string;
            done?: boolean;
            error?: string;
          };
        } catch {
          continue;
        }

        if (payload.error) {
          throw new Error(payload.error);
        }
        if (payload.delta) {
          fullText += payload.delta;
          onChunk?.(fullText);
        }
      }
    }

    // Flush any remaining buffered event line
    const trailing = buffer.trim();
    if (trailing.startsWith("data:")) {
      const jsonStr = trailing.slice(5).trim();
      if (jsonStr) {
        try {
          const payload = JSON.parse(jsonStr) as {
            delta?: string;
            error?: string;
          };
          if (payload.error) throw new Error(payload.error);
          if (payload.delta) {
            fullText += payload.delta;
            onChunk?.(fullText);
          }
        } catch (err) {
          if (err instanceof Error && err.message && !/JSON/i.test(err.message)) {
            throw err;
          }
        }
      }
    }

    if (!fullText.trim()) {
      throw new Error("Empty response from Gemini.");
    }

    return fullText;
  } catch (err: unknown) {
    if (opts.signal?.aborted) {
      throw createAbortError("Request aborted.");
    }
    if (didTimeout()) {
      throw new Error(
        "Gemini took too long to reply. Please try again with a shorter question.",
      );
    }
    if (err instanceof Error) throw err;
    throw new Error("Cannot reach StudyOS AI — check your internet connection.");
  } finally {
    cleanup();
  }
}
