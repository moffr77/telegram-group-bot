// providers.js
// Model chain: Groq first, Gemini second, then the free keyless routes.
//
// Keys are Worker secrets (GROQ_API_KEY, GEMINI_API_KEY). Nothing here reads a
// key from a file or from the repo, and no key is ever logged.

export class ProviderError extends Error {
  constructor(provider, status, message, retryAfter) {
    super(message);
    this.name = "ProviderError";
    this.provider = provider;
    this.status = status;
    this.retryAfter = retryAfter || 0;
  }
}

export class AllProvidersFailed extends Error {
  constructor(attempts) {
    super("every provider failed");
    this.name = "AllProvidersFailed";
    this.attempts = attempts;
  }
}

export const CHAIN = ["groq", "gemini", "pollinations", "llm7", "compat"];

// Groq keeps retiring model ids, so each entry falls through to the next.
// Checked live on a real Groq key on 2026-12-08: gpt-oss-120b, qwen3.8-27b and
// gpt-oss-20b answer; llama-3.3-70b-versatile is gone (404 model_not_found) and
// stays last only for accounts that still have it.
const GROQ_MODELS = [
  "openai/gpt-oss-120b",
  "qwen/qwen3.8-27b",
  "openai/gpt-oss-20b",
  "llama-3.3-70b-versatile",
];
// Checked live on a real Gemini key on 2026-12-08: 2.5-flash, 2.5-flash-lite and
// 2.0-flash are retired for new users; these three answer.
const GEMINI_MODELS = [
  "gemini-3-flash-preview",
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-2.5-flash",
];

const REQUEST_TIMEOUT_MS = 25000;
const RETRY_SLACK_MS = 5000;

export function configuredProviders(env) {
  const out = [];
  if (env && env.GROQ_API_KEY) out.push("groq");
  if (env && env.GEMINI_API_KEY) out.push("gemini");
  out.push("pollinations", "llm7");
  if (env && env.OPENAI_COMPAT_URL) out.push("compat");
  return out;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithTimeout(url, init, ms = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function readBody(res) {
  const raw = await res.text();
  try {
    return { raw, json: raw ? JSON.parse(raw) : null };
  } catch {
    return { raw, json: null };
  }
}

function parseRetryAfter(res, body) {
  const header = res.headers && res.headers.get ? res.headers.get("retry-after") : null;
  if (header) {
    const asNumber = Number(header);
    if (Number.isFinite(asNumber)) return asNumber;
    const asDate = Date.parse(header);
    if (Number.isFinite(asDate)) return Math.max(0, Math.round((asDate - Date.now()) / 1000));
  }
  if (body && typeof body.retry_after === "number") return body.retry_after;
  if (body && body.error && typeof body.error.retry_after === "number") return body.error.retry_after;
  return 0;
}

function pickOpenAiText(json) {
  const choice = json && json.choices && json.choices[0];
  if (!choice) return "";
  const message = choice.message || {};
  if (typeof message.content === "string" && message.content.trim()) return message.content.trim();
  if (typeof message.reasoning === "string" && message.reasoning.trim()) return message.reasoning.trim();
  return "";
}

function isMissingModel(status, body) {
  if (status !== 400 && status !== 404) return false;
  const text = JSON.stringify(body || {}).toLowerCase();
  return (
    text.includes("model_not_found") ||
    text.includes("decommission") ||
    text.includes("does not exist") ||
    text.includes("not found") ||
    text.includes("not supported")
  );
}

// 1. Groq (needs GROQ_API_KEY). OpenAI-compatible.
async function groq(env, { messages, maxTokens }) {
  const key = env && env.GROQ_API_KEY;
  if (!key) throw new ProviderError("groq", 0, "GROQ_API_KEY not set", 0);
  let last = null;
  for (const model of GROQ_MODELS) {
    const res = await fetchWithTimeout("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model,
        messages,
        max_tokens: maxTokens,
        temperature: 0.4,
        // gpt-oss models are reasoning models; low effort keeps replies fast.
        ...(model.includes("gpt-oss") ? { reasoning_effort: "low" } : {}),
      }),
    });
    const { raw, json } = await readBody(res);
    if (!res.ok) {
      const err = new ProviderError(
        "groq",
        res.status,
        (json && json.error && json.error.message) || raw.slice(0, 200),
        parseRetryAfter(res, json)
      );
      if (isMissingModel(res.status, json)) {
        last = err;
        continue;
      }
      throw err;
    }
    const text = pickOpenAiText(json);
    if (!text) throw new ProviderError("groq", res.status, "empty reply", 0);
    return { text, model };
  }
  throw last || new ProviderError("groq", 0, "no usable Groq model", 0);
}

// 2. Google Gemini (needs GEMINI_API_KEY). Key travels in a header, never a URL.
async function gemini(env, { messages, maxTokens }) {
  const key = env && env.GEMINI_API_KEY;
  if (!key) throw new ProviderError("gemini", 0, "GEMINI_API_KEY not set", 0);

  const system = messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n");
  const contents = messages
    .filter((m) => m.role !== "system")
    .map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] }));

  let last = null;
  for (const model of GEMINI_MODELS) {
    const res = await fetchWithTimeout(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({
          contents,
          ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
          generationConfig: {
            maxOutputTokens: maxTokens,
            temperature: 0.4,
            // Gemini 3 answers with thinking tokens by default, which can eat
            // the whole budget and return a cut-off reply.
            thinkingConfig: { thinkingBudget: 0 },
          },
        }),
      }
    );
    const { raw, json } = await readBody(res);
    if (!res.ok) {
      const err = new ProviderError(
        "gemini",
        res.status,
        (json && json.error && json.error.message) || raw.slice(0, 200),
        parseRetryAfter(res, json)
      );
      if (isMissingModel(res.status, json)) {
        last = err;
        continue;
      }
      throw err;
    }
    const candidate = json && json.candidates && json.candidates[0];
    const text =
      candidate && candidate.content && Array.isArray(candidate.content.parts)
        ? candidate.content.parts
            .map((p) => (typeof p.text === "string" ? p.text : ""))
            .join("")
            .trim()
        : "";
    if (!text) {
      last = new ProviderError("gemini", res.status, "empty reply", 0);
      continue;
    }
    return { text, model };
  }
  throw last || new ProviderError("gemini", 0, "no usable Gemini model", 0);
}

// 3. Pollinations Classic, keyless, one anonymous model.
async function pollinations({ messages, maxTokens }) {
  const res = await fetchWithTimeout("https://text.pollinations.ai/openai", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "openai",
      messages,
      max_tokens: maxTokens,
      referrer: "telegram-group-bot",
    }),
  });
  const { raw, json } = await readBody(res);
  if (!res.ok) {
    throw new ProviderError(
      "pollinations",
      res.status,
      (json && json.error && json.error.message) || raw.slice(0, 200),
      parseRetryAfter(res, json)
    );
  }
  const text = pickOpenAiText(json);
  if (!text) throw new ProviderError("pollinations", res.status, "empty reply", 0);
  return { text, model: (json && json.model) || "openai" };
}

// 4. llm7.io, keyless, small free allowance per IP.
async function llm7({ messages, maxTokens }) {
  const res = await fetchWithTimeout("https://api.llm7.io/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-oss:20b", messages, max_tokens: maxTokens, stream: false }),
  });
  const { raw, json } = await readBody(res);
  if (!res.ok) {
    throw new ProviderError(
      "llm7",
      res.status,
      (json && json.error && json.error.message) || raw.slice(0, 200),
      parseRetryAfter(res, json)
    );
  }
  const text = pickOpenAiText(json);
  if (!text) throw new ProviderError("llm7", res.status, "empty reply", 0);
  return { text, model: (json && json.model) || "gpt-oss:20b" };
}

// 5. Any OpenAI-compatible endpoint the owner adds later (off by default).
async function compat(env, { messages, maxTokens }) {
  const base = env && env.OPENAI_COMPAT_URL;
  if (!base) throw new ProviderError("compat", 0, "OPENAI_COMPAT_URL not set", 0);
  const headers = { "content-type": "application/json" };
  if (env.OPENAI_COMPAT_KEY) headers.authorization = `Bearer ${env.OPENAI_COMPAT_KEY}`;
  const res = await fetchWithTimeout(base, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: env.OPENAI_COMPAT_MODEL || "gpt-oss-20b",
      messages,
      max_tokens: maxTokens,
      stream: false,
    }),
  });
  const { raw, json } = await readBody(res);
  if (!res.ok) {
    throw new ProviderError(
      "compat",
      res.status,
      (json && json.error && json.error.message) || raw.slice(0, 200),
      parseRetryAfter(res, json)
    );
  }
  const text = pickOpenAiText(json);
  if (!text) throw new ProviderError("compat", res.status, "empty reply", 0);
  return { text, model: (json && json.model) || "custom" };
}

const RUNNERS = { groq, gemini, pollinations, llm7, compat };

async function callProvider(name, env, payload) {
  const runner = RUNNERS[name];
  if (!runner) throw new ProviderError(name, 0, "unknown provider", 0);
  return runner(env, payload);
}

/**
 * Ask the chain for one reply.
 * @returns {Promise<{text: string, provider: string, model: string, attempts: Array}>}
 */
export async function runChat(env, { messages, maxTokens = 900, preferred }) {
  const attempts = [];
  const order = preferred
    ? [preferred, ...CHAIN.filter((p) => p !== preferred)]
    : [...CHAIN];

  for (const name of order) {
    if (name === "groq" && !(env && env.GROQ_API_KEY)) {
      attempts.push({ provider: name, ok: false, error: "not configured" });
      continue;
    }
    if (name === "gemini" && !(env && env.GEMINI_API_KEY)) {
      attempts.push({ provider: name, ok: false, error: "not configured" });
      continue;
    }
    if (name === "compat" && !(env && env.OPENAI_COMPAT_URL)) {
      attempts.push({ provider: name, ok: false, error: "not configured" });
      continue;
    }

    for (let tryIndex = 0; tryIndex < 2; tryIndex += 1) {
      try {
        const result = await callProvider(name, env, { messages, maxTokens });
        attempts.push({ provider: name, ok: true });
        return { text: result.text, provider: name, model: result.model, attempts };
      } catch (err) {
        const retryable =
          err && (err.status === 402 || err.status === 429 || err.status === 503 || err.status === 500);
        const waitMs = Math.min((err && err.retryAfter ? err.retryAfter : 0) * 1000, RETRY_SLACK_MS);
        const lastTry = tryIndex === 1;
        attempts.push({
          provider: name,
          ok: false,
          status: err && err.status,
          error: (err && err.message ? err.message : String(err)).slice(0, 160),
          retried: !lastTry && retryable,
        });
        if (retryable && !lastTry) {
          if (waitMs > 0) await sleep(waitMs);
          continue;
        }
        break;
      }
    }
  }

  throw new AllProvidersFailed(attempts);
}

export function describeAttempts(attempts) {
  return (attempts || [])
    .map((a) => {
      if (a.ok) return `${a.provider}: ok`;
      const status = a.status ? ` ${a.status}` : "";
      return `${a.provider}:${status} ${a.error || "failed"}`;
    })
    .join(" | ");
}
