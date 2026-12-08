// providers.js
// The free (keyless) inference routes this bot talks to, plus the fallback chain.
//
// Every route below was called live on 2026-12-08 from a clean IP and answered
// without any API key. They are other people's free services: they can be slow,
// rate limited, or switch models without notice. That is exactly why the bot
// keeps a chain instead of one endpoint.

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

// What /model offers. "auto" walks the whole chain.
export const MODELS = [
  {
    id: "auto",
    label: "تلقائي (أول مسار فاضي)",
    provider: null,
    note: "بيجرب المسارات بالترتيب لحد ما واحد يرد",
  },
  {
    id: "pollinations",
    label: "gpt-oss-20b · Pollinations",
    provider: "pollinations",
    model: "openai",
    note: "بدون مفتاح · حد 45 ثانية بين الطلبات و100 رد في اليوم",
  },
  {
    id: "llm7",
    label: "gpt-oss-20b · llm7.io",
    provider: "llm7",
    model: "gpt-oss:20b",
    note: "بدون مفتاح · رصيد مجاني صغير لكل IP",
  },
  {
    id: "workers-ai",
    label: "Llama 3.3 70B · Workers AI",
    provider: "workers-ai",
    model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    needsBinding: "AI",
    note: "بدون مفتاح · بيشتغل بس لو ربطت Workers AI في wrangler.toml",
  },
  {
    id: "compat",
    label: "مسار خارجي (OpenAI-compatible)",
    provider: "compat",
    model: "custom",
    needsEnv: "OPENAI_COMPAT_URL",
    note: "اختياري · بيشتغل لو ظبطت OPENAI_COMPAT_URL",
  },
];

export const CHAIN = ["pollinations", "workers-ai", "llm7", "pollinations-get", "compat"];

const REQUEST_TIMEOUT_MS = 25000;
const RETRY_SLACK_MS = 6000;

export function availableModels(env) {
  return MODELS.filter((m) => {
    if (m.needsBinding && !(env && env[m.needsBinding])) return false;
    if (m.needsEnv && !(env && env[m.needsEnv])) return false;
    return true;
  });
}

export function findModel(id) {
  return MODELS.find((m) => m.id === id) || MODELS[0];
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

function pickText(json) {
  if (!json) return "";
  if (typeof json === "string") return json.trim();
  // OpenAI-compatible shape.
  const choice = json.choices && json.choices[0];
  if (choice) {
    const message = choice.message || {};
    if (typeof message.content === "string" && message.content.trim()) return message.content.trim();
    // Reasoning models can spend the whole budget on the reasoning field.
    if (typeof message.reasoning === "string" && message.reasoning.trim()) return message.reasoning.trim();
    if (typeof choice.text === "string" && choice.text.trim()) return choice.text.trim();
  }
  // Cloudflare Workers AI shape.
  if (typeof json.response === "string" && json.response.trim()) return json.response.trim();
  if (json.result && typeof json.result.response === "string") return json.result.response.trim();
  return "";
}

async function readBody(res) {
  const raw = await res.text();
  try {
    return { raw, json: raw ? JSON.parse(raw) : null };
  } catch {
    return { raw, json: null };
  }
}

// 1. Pollinations Classic, OpenAI-compatible endpoint. No key, one model.
async function pollinations({ messages, maxTokens }) {
  const res = await fetchWithTimeout("https://text.pollinations.ai/openai", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "openai",
      messages,
      max_tokens: maxTokens,
      referrer: "telegram-free-ai-bot",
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
  const text = pickText(json);
  if (!text) throw new ProviderError("pollinations", res.status, "empty reply", 0);
  return { text, model: (json && json.model) || "openai" };
}

// 2. llm7.io, OpenAI-compatible, no key on its small free allowance.
async function llm7({ messages, maxTokens }) {
  const res = await fetchWithTimeout("https://api.llm7.io/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "gpt-oss:20b",
      messages,
      max_tokens: maxTokens,
      stream: false,
    }),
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
  const text = pickText(json);
  if (!text) throw new ProviderError("llm7", res.status, "empty reply", 0);
  return { text, model: (json && json.model) || "gpt-oss:20b" };
}

// 3. Pollinations simple text endpoint: a different code path on the same
//    service, used when the chat-completions route refuses the request.
async function pollinationsGet({ messages }) {
  const system = messages.find((m) => m.role === "system");
  const convo = messages
    .filter((m) => m.role !== "system")
    .map((m) => (m.role === "assistant" ? `Assistant: ${m.content}` : m.content))
    .join("\n\n");
  const params = new URLSearchParams();
  if (system) params.set("system", system.content);
  params.set("model", "openai");
  const url = `https://text.pollinations.ai/${encodeURIComponent(convo)}?${params.toString()}`;
  const res = await fetchWithTimeout(url, { method: "GET" });
  const { raw, json } = await readBody(res);
  if (!res.ok) {
    throw new ProviderError(
      "pollinations-get",
      res.status,
      (json && json.error && json.error.message) || raw.slice(0, 200),
      parseRetryAfter(res, json)
    );
  }
  const text = json ? pickText(json) : raw.trim();
  if (!text) throw new ProviderError("pollinations-get", res.status, "empty reply", 0);
  return { text, model: "openai" };
}

// 4. Cloudflare Workers AI. No API key at all: it runs on the same account as
//    the Worker, through a binding. Only active when [ai] is in wrangler.toml.
async function workersAi(env, { messages, maxTokens }) {
  if (!env || !env.AI) {
    throw new ProviderError("workers-ai", 0, "binding AI not configured", 0);
  }
  const model = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
  const result = await env.AI.run(model, { messages, max_tokens: maxTokens });
  const text = pickText(result);
  if (!text) throw new ProviderError("workers-ai", 0, "empty reply", 0);
  return { text, model };
}

// 5. Optional: any OpenAI-compatible endpoint the owner wires up later
//    (a free key on another provider, or a local Ollama behind a tunnel).
//    Off unless OPENAI_COMPAT_URL is set.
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
  const text = pickText(json);
  if (!text) throw new ProviderError("compat", res.status, "empty reply", 0);
  return { text, model: (json && json.model) || "custom" };
}

const RUNNERS = {
  pollinations,
  llm7,
  "pollinations-get": pollinationsGet,
  "workers-ai": workersAi,
  compat,
};

async function callProvider(name, env, payload) {
  const runner = RUNNERS[name];
  if (!runner) throw new ProviderError(name, 0, "unknown provider", 0);
  if (name === "workers-ai" || name === "compat") return runner(env, payload);
  return runner(payload);
}

function orderFor(modelId) {
  const chosen = findModel(modelId);
  if (!chosen || !chosen.provider) return [...CHAIN];
  return [chosen.provider, ...CHAIN.filter((p) => p !== chosen.provider)];
}

/**
 * Ask the chain for one reply.
 * @returns {Promise<{text: string, provider: string, model: string, attempts: Array}>}
 */
export async function runChat(env, { modelId, messages, maxTokens = 800 }) {
  const attempts = [];
  const order = orderFor(modelId);

  for (const name of order) {
    if (name === "workers-ai" && !(env && env.AI)) {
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
  return attempts
    .map((a) => {
      const label = a.provider;
      if (a.ok) return `${label}: ok`;
      const status = a.status ? ` ${a.status}` : "";
      return `${label}:${status} ${a.error || "failed"}`;
    })
    .join(" | ");
}
