import express, { type Request, type Response } from "express";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GoogleGenAI } from "@google/genai";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = 3000;
const HOST = "0.0.0.0";
const MODEL = "gemini-helium";
const REQUEST_TIMEOUT_MS = 60_000;

const MAX_PROMPT_CHARS = 32_000;
const MAX_SYSTEM_CHARS = 64_000;
const MAX_HISTORY_ITEMS = 12;
const MAX_HISTORY_TEXT_CHARS = 16_000;
const MAX_IMAGES = 4;
const MAX_IMAGE_BASE64_CHARS = 8_000_000;
const ALLOWED_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

interface IncomingImage {
  mime: string;
  data: string;
  name?: string;
}

interface IncomingHistoryMessage {
  role: "user" | "model";
  text: string;
}

interface NormalizedGeminiRequest {
  prompt: string;
  systemInstruction?: string;
  history: IncomingHistoryMessage[];
  images: IncomingImage[];
}

type TextBlock = { type: "text"; text: string };
type ImageBlock = { type: "image"; mime_type: string; data: string };
type ContentBlock = TextBlock | ImageBlock;
type InteractionInput =
  | string
  | ContentBlock[]
  | Array<
      | { type: "user_input"; content: ContentBlock[] }
      | { type: "model_output"; content: TextBlock[] }
    >;

const USER_API_KEY_HEADER = "x-gemini-api-key";
const MIN_API_KEY_LEN = 10;
const MAX_API_KEY_LEN = 256;
const VERIFY_TIMEOUT_MS = 20_000;

function extractUserApiKey(req: Request): string {
  const raw = req.headers[USER_API_KEY_HEADER];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string") return "";
  const cleaned = value.trim();
  if (
    cleaned.length < MIN_API_KEY_LEN ||
    cleaned.length > MAX_API_KEY_LEN ||
    /[\r\n\0\s]/.test(cleaned)
  ) {
    return "";
  }
  return cleaned;
}

function createGeminiClient(apiKey: string): GoogleGenAI {
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { "User-Agent": "aistudio-build" } },
  });
}

function buildSystemInstruction(systemContext?: string): string {
  const base =
    "You are StudyOS AI, a friendly study coach inside a study-planner app. " +
    "Be concise, motivating and specific. Use markdown (bold, lists) when helpful.";
  if (!systemContext) return base;
  return (
    `${base} ` +
    "The user's current app data is provided below — use it to personalize answers.\n\n" +
    "=== USER DATA ===\n" +
    systemContext +
    "\n=== END USER DATA ==="
  );
}

type ValidationResult = {
  ok: boolean;
  value?: NormalizedGeminiRequest;
  error?: string;
};

function validateAndNormalizeBody(body: unknown): ValidationResult {
  if (!body || typeof body !== "object") {
    return { ok: false, error: "Invalid request body." };
  }
  const raw = body as Record<string, unknown>;

  const prompt = typeof raw.prompt === "string" ? raw.prompt.trim() : "";
  if (prompt.length > MAX_PROMPT_CHARS) {
    return {
      ok: false,
      error: "Prompt is too long. Please shorten your message.",
    };
  }

  let systemInstruction: string | undefined;
  if (typeof raw.systemContext === "string" && raw.systemContext.trim()) {
    systemInstruction = buildSystemInstruction(
      raw.systemContext.slice(0, MAX_SYSTEM_CHARS),
    );
  } else {
    systemInstruction = buildSystemInstruction();
  }

  const images: IncomingImage[] = [];
  if (raw.images !== undefined) {
    if (!Array.isArray(raw.images)) {
      return { ok: false, error: "Invalid images field." };
    }
    if (raw.images.length > MAX_IMAGES) {
      return {
        ok: false,
        error: `Please attach at most ${MAX_IMAGES} images per message.`,
      };
    }
    for (const item of raw.images) {
      if (!item || typeof item !== "object") {
        return { ok: false, error: "Invalid image attachment." };
      }
      const img = item as Record<string, unknown>;
      const mime = typeof img.mime === "string" ? img.mime.trim().toLowerCase() : "";
      const data = typeof img.data === "string" ? img.data.trim() : "";
      if (!ALLOWED_IMAGE_MIMES.has(mime)) {
        return { ok: false, error: "Unsupported image format." };
      }
      if (!data || data.length > MAX_IMAGE_BASE64_CHARS) {
        return { ok: false, error: "Attached image is empty or too large." };
      }
      images.push({ mime, data });
    }
  }

  if (!prompt && images.length === 0) {
    return { ok: false, error: "Please enter a message or attach an image." };
  }

  const history: IncomingHistoryMessage[] = [];
  if (raw.history !== undefined) {
    if (!Array.isArray(raw.history)) {
      return { ok: false, error: "Invalid history field." };
    }
    for (const entry of raw.history.slice(-MAX_HISTORY_ITEMS)) {
      if (!entry || typeof entry !== "object") continue;
      const msg = entry as Record<string, unknown>;
      const role = msg.role === "model" ? "model" : msg.role === "user" ? "user" : null;
      const text = typeof msg.text === "string" ? msg.text.trim() : "";
      if (!role || !text) continue;
      history.push({ role, text: text.slice(0, MAX_HISTORY_TEXT_CHARS) });
    }
  }

  return {
    ok: true,
    value: {
      prompt: prompt || "Solve the question in this image step by step.",
      systemInstruction,
      history,
      images,
    },
  };
}

function buildInteractionInput(req: NormalizedGeminiRequest): InteractionInput {
  const currentContent: ContentBlock[] = [
    ...req.images.map(
      (img): ImageBlock => ({
        type: "image",
        mime_type: img.mime,
        data: img.data,
      }),
    ),
    { type: "text", text: req.prompt },
  ];

  if (req.history.length > 0) {
    const turns: Array<
      | { type: "user_input"; content: ContentBlock[] }
      | { type: "model_output"; content: TextBlock[] }
    > = req.history.map((m) =>
      m.role === "model"
        ? { type: "model_output", content: [{ type: "text", text: m.text }] }
        : { type: "user_input", content: [{ type: "text", text: m.text }] },
    );
    turns.push({ type: "user_input", content: currentContent });
    return turns;
  }

  if (req.images.length > 0) {
    return currentContent;
  }

  return req.prompt;
}

function errorText(err: unknown): string {
  if (!err) return "";
  if (typeof err === "string") return err;
  if (typeof err === "object") {
    const e = err as { status?: unknown; code?: unknown; message?: unknown };
    return `${String(e.status ?? "")} ${String(e.code ?? "")} ${String(e.message ?? "")}`;
  }
  return String(err);
}

function isTransientServerError(err: unknown): boolean {
  return /\b(500|503|504)\b|overloaded|UNAVAILABLE|INTERNAL/i.test(errorText(err));
}

function mapGeminiError(err: unknown): { status: number; message: string } {
  const text = errorText(err);
  if (/abort|timed out|TIMEOUT/i.test(text)) {
    return {
      status: 504,
      message: "Gemini took too long to reply. Please try again with a shorter question.",
    };
  }
  if (/API_KEY_INVALID|invalid api key|API key not valid|PERMISSION_DENIED|\b401\b|\b403\b/i.test(text)) {
    return {
      status: 403,
      message: "Your Gemini API key is invalid or does not have permission. Please double-check or update your key.",
    };
  }
  if (/RESOURCE_EXHAUSTED|\b429\b|quota|rate.?limit/i.test(text)) {
    return {
      status: 429,
      message: "Your Gemini API key hit a rate limit or quota. Wait a moment and try again, or check your Google AI Studio quota.",
    };
  }
  if (/NOT_FOUND|\b404\b/i.test(text)) {
    return {
      status: 404,
      message: "The configured Gemini model could not be found for this API key.",
    };
  }
  if (/UNAVAILABLE|\b503\b|overloaded/i.test(text)) {
    return {
      status: 503,
      message: "Gemini is busy right now. Please try again in a minute.",
    };
  }
  return {
    status: 502,
    message: "StudyOS AI could not complete this request. Please try again.",
  };
}

function logSafeGeminiError(route: string, status: number, err: unknown) {
  const code =
    err && typeof err === "object"
      ? String((err as { status?: unknown; code?: unknown }).status ?? (err as { code?: unknown }).code ?? "")
      : "";
  console.error(`[${route}] Gemini request failed (status=${status}${code ? `, code=${code}` : ""})`);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function withRetry<T>(fn: () => Promise<T>, retries = 3): Promise<T> {
  let lastError: unknown;
  for (let i = 0; i < retries; i++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (isTransientServerError(err) && i < retries - 1) {
        await sleep(1000 * (i + 1) + Math.floor(Math.random() * 400));
        continue;
      }
      throw err;
    }
  }
  throw lastError;
}

async function createServer() {
  const app = express();
  app.use(express.json({ limit: "12mb" }));

  // Lightweight status endpoint (BYOK mode — never stores or echoes user keys)
  app.get("/api/gemini/status", (req: Request, res: Response) => {
    res.json({
      mode: "byok",
      configured: Boolean(extractUserApiKey(req)),
    });
  });

  // Verify a user-supplied Gemini API key without storing it on the server
  app.post("/api/gemini/verify", async (req: Request, res: Response) => {
    const apiKey = extractUserApiKey(req);
    if (!apiKey) {
      res.status(400).json({
        ok: false,
        error: "Please enter a valid Gemini API key.",
      });
      return;
    }

    const ai = createGeminiClient(apiKey);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), VERIFY_TIMEOUT_MS);
    try {
      await ai.interactions.create(
        {
          model: MODEL,
          input: "Reply with OK.",
          store: false,
        },
        { signal: controller.signal },
      );
      res.json({ ok: true });
    } catch (err) {
      const mapped = mapGeminiError(err);
      logSafeGeminiError("api/gemini/verify", mapped.status, err);
      res.status(mapped.status).json({ ok: false, error: mapped.message });
    } finally {
      clearTimeout(timer);
    }
  });

  // Non-streaming generation endpoint
  app.post("/api/gemini/generate", async (req: Request, res: Response) => {
    const apiKey = extractUserApiKey(req);
    if (!apiKey) {
      res.status(401).json({
        error: "Please add your own Gemini API key to use StudyOS AI.",
      });
      return;
    }
    const ai = createGeminiClient(apiKey);

    const parsed = validateAndNormalizeBody(req.body);
    if (!parsed.ok || !parsed.value) {
      res.status(400).json({ error: parsed.error || "Invalid request." });
      return;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
      const input = buildInteractionInput(parsed.value);
      const systemInstruction = parsed.value.systemInstruction;
      const interaction = await withRetry(() =>
        ai.interactions.create(
          {
            model: MODEL,
            input: input as Parameters<typeof ai.interactions.create>[0]["input"],
            system_instruction: systemInstruction,
            store: false,
          },
          { signal: controller.signal },
        ),
      );

      const text = interaction.output_text?.trim() ?? "";
      if (!text) {
        res.status(502).json({ error: "Empty response from Gemini." });
        return;
      }

      res.json({ text });
    } catch (err) {
      const mapped = mapGeminiError(err);
      logSafeGeminiError("api/gemini/generate", mapped.status, err);
      res.status(mapped.status).json({ error: mapped.message });
    } finally {
      clearTimeout(timer);
    }
  });

  // Streaming SSE endpoint
  app.post("/api/gemini/stream", async (req: Request, res: Response) => {
    const apiKey = extractUserApiKey(req);
    if (!apiKey) {
      res.status(401).json({
        error: "Please add your own Gemini API key to use StudyOS AI.",
      });
      return;
    }
    const ai = createGeminiClient(apiKey);

    const parsed = validateAndNormalizeBody(req.body);
    if (!parsed.ok || !parsed.value) {
      res.status(400).json({ error: parsed.error || "Invalid request." });
      return;
    }

    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    let clientClosed = false;

    const sendEvent = (payload: Record<string, unknown>) => {
      if (clientClosed || res.writableEnded) return;
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    req.on("close", () => {
      clientClosed = true;
      controller.abort();
    });

    try {
      const input = buildInteractionInput(parsed.value);
      const systemInstruction = parsed.value.systemInstruction;
      const stream = await withRetry(() =>
        ai.interactions.create(
          {
            model: MODEL,
            input: input as Parameters<typeof ai.interactions.create>[0]["input"],
            system_instruction: systemInstruction,
            stream: true,
            store: false,
          },
          { signal: controller.signal },
        ),
      );

      let emittedAny = false;
      for await (const event of stream) {
        if (clientClosed) break;
        if (event.event_type === "step.delta" && event.delta.type === "text") {
          const piece = event.delta.text;
          if (piece) {
            emittedAny = true;
            sendEvent({ delta: piece });
          }
        }
      }

      if (!clientClosed) {
        if (!emittedAny) {
          sendEvent({ error: "Empty response from Gemini." });
        } else {
          sendEvent({ done: true });
        }
      }
    } catch (err) {
      if (!clientClosed) {
        const mapped = mapGeminiError(err);
        logSafeGeminiError("api/gemini/stream", mapped.status, err);
        sendEvent({ error: mapped.message });
      }
    } finally {
      clearTimeout(timer);
      if (!res.writableEnded) {
        res.end();
      }
    }
  });

  // Unknown API route guard
  app.use("/api", (_req: Request, res: Response) => {
    res.status(404).json({ error: "API route not found." });
  });

  // Frontend middleware (Vite in dev, built dist/ in production)
  const isProd = process.env.NODE_ENV === "production";
  if (isProd) {
    const distDir = path.resolve(__dirname, "dist");
    app.use(express.static(distDir));
    app.use((_req: Request, res: Response) => {
      const indexFile = path.join(distDir, "index.html");
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send("Build output not found. Run npm run build first.");
      }
    });
  } else {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        host: HOST,
        port: PORT,
        allowedHosts: true,
      },
      appType: "spa",
    });
    app.use(vite.middlewares);
  }

  app.listen(PORT, HOST, () => {
    console.log(`StudyOS server running at http://${HOST}:${PORT}`);
  });
}

void createServer();
