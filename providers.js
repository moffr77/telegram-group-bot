// providers.js
// Model chain: Groq first, Gemini second, then the free keyless routes.
//
// Keys are Worker secrets (GROQ_API_KEY, GEMINI_API_KEY). Nothing here reads a
// key from a file or from the repo, and no key is ever logged.


// Wire values, not copy: mime types, the multipart filename, the browser string
// a probe sends, and the model ids a diagnostic calls. The lint keeps prose in
// the phrase table, so these live with the plumbing.
export const MIME_JPEG = "image/jpeg";
export const MIME_PNG = "image/png";
export const PHOTO_FILE_NAME = "image.png";
export const BOT_UA = ["Mozilla/5.0", "(Macintosh; Intel Mac OS X 10_15_7)", "AppleWebKit/537.36", "(KHTML, like Gecko)", "Chrome/131.0", "Safari/537.36"].join(" ");
export const DIAG_MODELS = ["@cf/black-forest-labs/flux-1-schnell", "@cf/stabilityai/stable-diffusion-xl-base-1.0"];
export const DIAG_PROMPT = "a red apple";
export const DIAG_PROMPT_FULL = DIAG_PROMPT + " on a table";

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

// Free first, and every rung is free: a spent key on one rung is not the end
// of the feature. Workers AI sits third because its free allocation is the
// most generous of the keyless options.
export const CHAIN = ["groq", "gemini", "workers-ai", "pollinations", "llm7", "compat"];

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
  if (env && env.AI && typeof env.AI.run === "function") out.push("workers-ai");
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

// Speech to text through Gemini's audio input. Used by the transcribe
// command: the audio travels as inline data in the request body, so the bot
// needs no file host and no extra service.
const TRANSCRIBE_PROMPT = [
  "Transcribe this voice message word for word in the language spoken.",
  "Return only the transcript, without comments or speaker labels.",
  "If there is no speech at all, return exactly: (no speech)",
].join(" ");

export async function transcribeAudio(env, { data, mimeType = "audio/ogg", maxTokens = 900 }) {
  const key = env && env.GEMINI_API_KEY;
  if (!key) throw new ProviderError("gemini", 0, "GEMINI_API_KEY not set", 0);
  if (!data) throw new ProviderError("gemini", 0, "no audio", 0);

  let last = null;
  for (const model of GEMINI_MODELS) {
    const res = await fetchWithTimeout(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({
          contents: [
            {
              role: "user",
              parts: [{ text: TRANSCRIBE_PROMPT }, { inlineData: { mimeType, data } }],
            },
          ],
          generationConfig: {
            maxOutputTokens: maxTokens,
            temperature: 0,
            thinkingConfig: { thinkingBudget: 0 },
          },
        }),
      },
      60000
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
        ? candidate.content.parts.map((p) => (typeof p.text === "string" ? p.text : "")).join("").trim()
        : "";
    if (!text) {
      last = new ProviderError("gemini", res.status, "empty transcript", 0);
      continue;
    }
    return text;
  }
  throw last || new ProviderError("gemini", 0, "no usable Gemini model", 0);
}

// Text to speech through Cloudflare Workers AI, which runs inside the Worker
// and needs no extra key. The models return MP3 audio, so the caller posts it
// with sendAudio (Telegram only accepts OGG/OPUS in sendVoice).
// Voice models on Workers AI. melotts was retired on 2026-11-20 (error 5028),
// so the chain starts with its suggested replacement, aura-2-en, and falls back
// to aura-1. Both answer with a ReadableStream of audio.
const TTS_MODELS = ["@cf/deepgram/aura-2-en", "@cf/deepgram/aura-1"];
const TTS_VOICE = "vesta"; // warm and unhurried; tts voice <name> overrides it per group

// aura speaks English only, so the other nine UI languages go through Google's
// free translate voice: no key, no bill, an MP3 per request. Telegram plays the
// MP3 as an audio file rather than a voice bubble, which is the honest trade.
const VOICE_LANGS = { en: "en", ar: "ar", es: "es", fr: "fr", de: "de", pt: "pt", ru: "ru", tr: "tr", hi: "hi", id: "id" };

function chunkText(text, size = 190) {
  const words = String(text || "").split(/\s+/).filter(Boolean);
  const chunks = [];
  let line = "";
  for (const word of words) {
    if ((line + " " + word).trim().length > size) {
      if (line) chunks.push(line);
      line = word;
    } else {
      line = `${line} ${word}`.trim();
    }
  }
  if (line) chunks.push(line);
  return chunks.slice(0, 6);
}

// Microsoft Edge's read-aloud service. Free, no key, no card: the same public
// endpoint the browser uses. Neural voices, and a real Egyptian Arabic voice.
const EDGE_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
const EDGE_ORIGIN = "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold";
const EDGE_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0";
const EDGE_VERSION = "2-143.0.3650.75";

// One natural female voice per language. Any name can be overridden per group
// with tts voice <name>, and any of Microsoft's voice names works.
export const EDGE_VOICES = {
  en: "en-US-AvaMultilingualNeural",
  ar: "ar-EG-SalmaNeural",
  es: "es-ES-ElviraNeural",
  fr: "fr-FR-DeniseNeural",
  de: "de-DE-KatjaNeural",
  pt: "pt-BR-FranciscaNeural",
  ru: "ru-RU-SvetlanaNeural",
  tr: "tr-TR-EmelNeural",
  hi: "hi-IN-SwaraNeural",
  id: "id-ID-GadisNeural",
};

function edgeLangTag(voice) {
  const match = /^([a-z]{2,3}-[A-Z]{2})-/i.exec(String(voice || ""));
  return match ? match[1] : "en-US";
}

function escapeXml(text) {
  return String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function splitForSpeech(text, limit = 550) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (clean.length <= limit) return clean ? [clean] : [];
  const parts = [];
  let rest = clean;
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    const cut = Math.max(window.lastIndexOf(". "), window.lastIndexOf("? "), window.lastIndexOf("! "), window.lastIndexOf("، "), window.lastIndexOf(" "));
    const at = cut > limit * 0.4 ? cut + 1 : limit;
    parts.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

// Numbers from the reference client, needed to build the voice token.
const SHA_INITIAL = [1779033703, 3144134277, 1013904242, 2773480762, 1359893119, 2600822924, 528734635, 1541459225];
const SHA_STATE = [4255104674, 2435071207, 3192492180, 3442351626, 1811967817, 79508907, 4272990180, 66059218];
const SHA_SCHEDULE = [3945054110, 358115615, 2696978146, 217723578, 2787307148, 3520959633, 3235718560, 4192668342, 4039316851, 1884868174, 1904797190, 15051571, 3529027680, 1920361828];
const SHA_ROUND = [1116352408, 1899447441, 3049323471, 3921009573, 961987163, 1508970993, 2453635748, 2870763221, 3624381080, 310598401, 607225278, 1426881987, 1925078388, 2162078206, 2614888103, 3248222580, 3835390401, 4022224774, 264347078, 604807628, 770255983, 1249150122, 1555081692, 1996064986, 2554220882, 2821834349, 2952996808, 3210313671, 3336571891, 3584528711, 113926993, 338241895, 666307205, 773529912, 1294757372, 1396182291, 1695183700, 1986661051, 2177026350, 2456956037, 2730485921, 2820302411, 3259730800, 3345764771, 3516065817, 3600352804, 4094571909, 275423344, 430227734, 506948616, 659060556, 883997877, 958139571, 1322822218, 1537002063, 1747873779, 1955562222, 2024104815, 2227730452, 2361852424, 2428436474, 2756734187, 3204031479, 3329325298];
const SHA_BLOCK = [1116352408, 1899447441, 3049323471, 3921009573, 961987163, 1508970993, 2453635748, 2870763221, 3624381080, 310598401, 607225278, 1426881987, 1925078388, 2162078206, 3386640039, 3248222580, 3835390401, 4022224774, 264347078, 604807628, 770255983, 1249150122, 1555081692, 1996064986, 2554220882, 2821834349, 2952996808, 3210313671, 3336571891, 3584528711, 113926993, 338241895, 666307205, 773529912, 1294757372, 1396182291, 1695183700, 1986661051, 2177026350, 2456956037, 2730485921, 2820302411, 3259730800, 3345764771, 3516065817, 3600352804, 4094571909, 275423344, 430227734, 506948616, 659060556, 883997877, 958139571, 1322822218, 1537002063, 1747873779, 1955562222, 2024104815, 2227730452, 2361852424, 2428436474, 2756734187, 3204031479, 3329325298];
const SIGMA0_ADJ = 94112640;
const SIGMA1_ADJ = 758464;
const ADJUSTMENT = 3386640039;
const CS64_FACTOR = 2190031155;
const CS64_ADJ0 = 4076407578;
const CS64_ADJ1 = 186253312;
const CS64_COEFFS = [[3895366065, 3005677776], [1155409094, 2296378653], [1005282748, 693190712], [3365689651, 3005795295], [2367603217, 3557143765], [827258325, 652566332], [3911487921, 1618477510], [4037392853, 2192753147], [101076211, 4199654362], [3665427040, 545047652], [3201434976, 1010595059], [2314848760, 3536931681], [905590982, 3137643201], [3410617286, 3311559015]];
const u32 = (value) => value >>> 0;
const add32 = (...parts) => {
  let sum = 0;
  for (const part of parts) sum = (sum + (part >>> 0)) >>> 0;
  return sum;
};
const rol16 = (value) => {
  const v = value >>> 0;
  return ((v << 16) | (v >>> 16)) >>> 0;
};
const rotr = (x, n) => ((x >>> n) | (x << (32 - n))) >>> 0;
const smallSig0 = (x) => (rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3)) >>> 0;
const smallSig1 = (x) => (rotr(x, 17) ^ rotr(x, 19) ^ (x >>> 10)) >>> 0;
const bigSig0 = (x) => (rotr(x, 2) ^ rotr(x, 13) ^ rotr(x, 22)) >>> 0;
const bigSig1 = (x) => (rotr(x, 6) ^ rotr(x, 11) ^ rotr(x, 25)) >>> 0;
const choose = (x, y, z) => ((x & y) ^ (~x & z)) >>> 0;
const majority = (x, y, z) => ((x & y) ^ (x & z) ^ (y & z)) >>> 0;

function expandWords(words, from = 16) {
  for (let index = from; index < 64; index += 1) {
    words[index] = add32(smallSig1(words[index - 2]), words[index - 7], smallSig0(words[index - 15]), words[index - 16]);
  }
}

function compressBlock(state, words, constants, first = 0) {
  let [a, b, c, d, e, f, g, h] = state.map(u32);
  for (let index = first; index < 64; index += 1) {
    const t1 = add32(h, bigSig1(e), choose(e, f, g), constants[index] >>> 0, words[index] >>> 0);
    const t2 = add32(bigSig0(a), majority(a, b, c));
    h = g;
    g = f;
    f = e;
    e = add32(d, t1);
    d = c;
    c = b;
    b = a;
    a = add32(t1, t2);
  }
  return [a, b, c, d, e, f, g, h];
}

function seededState(seed) {
  const words = new Array(64).fill(0);
  words[14] = ((seed[0] << 16) | (seed[1] << 8) | seed[2]) >>> 0;
  words[15] = ((seed[3] << 24) | (seed[4] << 16) | (seed[5] << 8) | seed[6]) >>> 0;
  for (let index = 16; index <= 29; index += 1) {
    let value = SHA_SCHEDULE[index - 16] >>> 0;
    let sig1 = smallSig1(words[index - 2]);
    if (index === 16) sig1 = (sig1 ^ SIGMA1_ADJ) >>> 0;
    value = add32(value, sig1);
    if (index - 7 >= 14) value = add32(value, words[index - 7]);
    if (index - 15 >= 14) {
      let sig0 = smallSig0(words[index - 15]);
      if (index === 29) sig0 = (sig0 ^ SIGMA0_ADJ) >>> 0;
      value = add32(value, sig0);
    }
    words[index] = value;
  }
  words[30] = add32(
    smallSig1(words[28]),
    words[23],
    smallSig0(words[15]),
    words[14],
    ADJUSTMENT,
    (0 - (SHA_ROUND[14] >>> 0)) >>> 0
  );
  expandWords(words, 31);
  const working = compressBlock(SHA_STATE.map(u32), words, SHA_BLOCK, 14);
  return working.map((word, index) => add32(word, SHA_INITIAL[index]));
}

function tokenDigest(data) {
  const length = 57 + data.length;
  const padded = [...data.slice(7), 0x80];
  const padZeros = (((55 - length) % 64) + 64) % 64;
  for (let index = 0; index < padZeros; index += 1) padded.push(0);
  const bits = length * 8;
  const high = Math.floor(bits / 4294967296);
  const low = bits >>> 0;
  padded.push((high >>> 24) & 0xff, (high >>> 16) & 0xff, (high >>> 8) & 0xff, high & 0xff);
  padded.push((low >>> 24) & 0xff, (low >>> 16) & 0xff, (low >>> 8) & 0xff, low & 0xff);
  let state = seededState(data.slice(0, 7));
  for (let offset = 0; offset < padded.length; offset += 64) {
    const words = new Array(64).fill(0);
    for (let index = 0; index < 16; index += 1) {
      const at = offset + index * 4;
      words[index] = ((padded[at] << 24) | (padded[at + 1] << 16) | (padded[at + 2] << 8) | padded[at + 3]) >>> 0;
    }
    expandWords(words);
    const working = compressBlock(state, words, SHA_ROUND, 0);
    state = state.map((word, index) => add32(word, working[index]));
  }
  return state;
}

function cs64Words(data, digestBytes) {
  let keyA = u32(digestBytes[0] | (digestBytes[1] << 8) | (digestBytes[2] << 16) | (digestBytes[3] << 24));
  let keyB = u32(digestBytes[4] | (digestBytes[5] << 8) | (digestBytes[6] << 16) | (digestBytes[7] << 24));
  keyA = u32(keyA | 1);
  keyB = u32(keyB | 1);
  const factors = [u32(Math.imul(keyA, CS64_FACTOR)), u32(Math.imul(keyB, CS64_FACTOR))];
  const terms = CS64_COEFFS.map(([coefficient], index) => u32(Math.imul(coefficient, factors[index % 2])));
  const offsets = CS64_COEFFS.map(([, offset]) => offset >>> 0);
  const payload = [0, ...data];
  const words = [];
  for (let index = 0; index + 4 <= payload.length; index += 4) {
    words.push(u32(payload[index] | (payload[index + 1] << 8) | (payload[index + 2] << 16) | (payload[index + 3] << 24)));
  }
  const rest = payload.length % 4;
  if (rest) {
    let word = 0;
    for (let k = 0; k < rest; k += 1) word |= payload[payload.length - rest + k] << (8 * k);
    words.push(u32(word));
  }
  if (words.length % 2) words.push(0);
  words.forEach((word, index) => {
    const key = index % 2 === 0 ? keyA : keyB;
    let term = u32(Math.imul(word, key));
    let offset = u32(Math.imul(rol16(word), index % 2 === 0 ? 0xef0569fb : 0xc31713db));
    if (index === 0) {
      term = u32(term + u32(Math.imul(CS64_ADJ0, factors[0])));
      offset = u32(offset + CS64_ADJ1);
    }
    terms.push(u32(term));
    offsets.push(u32(offset));
  });
  let swapAcc = 0;
  let swapLast = 0;
  let state = 0;
  let acc = 0;
  for (let index = 0; index < terms.length; index += 2) {
    const x = terms[index];
    const y = terms[index + 1];
    let t = rol16(u32(offsets[index] + x));
    let q = u32(Math.imul(t, 0x76f50f34));
    swapAcc = u32(swapAcc + u32(u32(Math.imul(rol16(q), 0xc3efea97)) + q));
    t = rol16(u32(offsets[index + 1] + y));
    q = u32(Math.imul(t, 0x1881ce3c));
    swapLast = u32(u32(Math.imul(rol16(q), 0x35bd1ec9)) + q);
    swapAcc = u32(swapAcc + swapLast);
    state = u32(u32(Math.imul(state, keyA)) + x);
    state = u32(Math.imul(rol16(state), 0xcf98b111));
    state = u32(Math.imul(rol16(state), 0x87085b9f));
    state = u32(Math.imul(rol16(state), 0x12ceb96d));
    state = u32(Math.imul(rol16(state), 0x257e1d83));
    acc = u32(acc + state);
    t = u32(u32(Math.imul(state, keyB)) + y);
    t = u32(Math.imul(rol16(t), 0xa27416f5));
    t = u32(Math.imul(rol16(t), 0xd38396ff));
    state = u32(Math.imul(rol16(u32(Math.imul(rol16(t), 0x7c932b89))), 0xbfa49f69));
    acc = u32(acc + state);
  }
  return [u32(swapLast ^ state), u32(swapAcc ^ acc)];
}

const hexLittleEndian = (word) =>
  [word & 0xff, (word >>> 8) & 0xff, (word >>> 16) & 0xff, (word >>> 24) & 0xff]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();

// The voice token Microsoft expects: a cs64 half plus a digest half over the
// five-minute tick count and the client token. Checked against the reference
// client for fixed timestamps before it was wired in.
async function edgeToken(nowMs) {
  const seconds = Math.floor((nowMs == null ? Date.now() : nowMs) / 1000);
  const ticks = BigInt(Math.floor(seconds / 300) * 300 + 11644473600) * 10000000n;
  const text = `${ticks.toString()}${EDGE_TOKEN}`;
  const data = Array.from(new TextEncoder().encode(text));
  const state = tokenDigest(data);
  const digestBytes = [];
  for (const word of state) digestBytes.push((word >>> 24) & 0xff, (word >>> 16) & 0xff, (word >>> 8) & 0xff, word & 0xff);
  const [first, second] = cs64Words(data, digestBytes);
  const digestHex = state.map((word) => word.toString(16).padStart(8, "0")).join("").toUpperCase();
  return `${hexLittleEndian(first)}${hexLittleEndian(second)}-${digestHex}`;
}

async function edgeSocket(url) {
  const attempts = [];
  try {
    const res = await fetch(url, {
      headers: {
        Upgrade: "websocket",
        Connection: "Upgrade",
        Origin: EDGE_ORIGIN,
        "User-Agent": EDGE_UA,
        "Sec-WebSocket-Version": "13",
        Cookie: `muid=${(crypto.randomUUID ? crypto.randomUUID() : String(Math.random())).replace(/-/g, "").toUpperCase()};`,
        Pragma: "no-cache",
        "Cache-Control": "no-cache",
        "Accept-Language": "en-US,en;q=0.9",
      },
    });
    const socket = res && res.webSocket;
    if (socket) return { socket, via: "fetch" };
    let body = "";
    try {
      body = String(await res.text()).slice(0, 120);
    } catch {
      body = "";
    }
    attempts.push({ via: "fetch", status: res ? res.status : 0, body });
  } catch (err) {
    attempts.push({ via: "fetch", error: String((err && err.message) || err).slice(0, 120) });
  }
  if (typeof WebSocket === "function") {
    try {
      const socket = new WebSocket(url.replace(/^https:/i, "wss:"));
      const opened = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), 8000);
        socket.addEventListener("open", () => {
          clearTimeout(timer);
          resolve(true);
        });
        socket.addEventListener("error", () => {
          clearTimeout(timer);
          resolve(false);
        });
        socket.addEventListener("close", () => {
          clearTimeout(timer);
          resolve(false);
        });
      });
      if (opened) return { socket, via: "constructor" };
      attempts.push({ via: "constructor", error: "did not open" });
    } catch (err) {
      attempts.push({ via: "constructor", error: String((err && err.message) || err).slice(0, 120) });
    }
  }
  const error = new ProviderError("edge-tts", 0, `no voice socket: ${JSON.stringify(attempts).slice(0, 400)}`, 0);
  throw error;
}

async function edgeOnce(text, voice, rate) {
  const id = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random()).replace(/-/g, "");
  const token = await edgeToken();
  const url =
    `https://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1` +
    `?TrustedClientToken=${EDGE_TOKEN}&Sec-MS-GEC=${token}&Sec-MS-GEC-Version=${EDGE_VERSION}&ConnectionId=${id}`;
  const opened = await edgeSocket(url);
  const socket = opened.socket;
  if (typeof socket.accept === "function") socket.accept();

  const chunks = [];
  const notes = [];
  let textSeen = 0;
  let binSeen = 0;
  const finished = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new ProviderError("edge-tts", 0, "the voice service timed out", 0)), 20000);
    socket.addEventListener("message", (event) => {
      const data = event.data;
      if (typeof data === "string") {
        textSeen += 1;
        if (textSeen <= 3) notes.push(`text:${data.replace(/\s+/g, " ").slice(0, 200)}`);
        if (data.includes("Path:turn.end")) {
          // The last audio frames can land right after the end marker.
          setTimeout(() => {
            clearTimeout(timer);
            resolve();
          }, 250);
        }
        return;
      }
      const view = new Uint8Array(data);
      if (view.length < 4) return;
      const headerLength = (view[0] << 8) | view[1];
      const header = new TextDecoder().decode(view.subarray(2, 2 + headerLength));
      binSeen += 1;
      if (binSeen <= 4) notes.push(`bin:${view.length}:${header.replace(/\s+/g, " ").slice(0, 80)}`);
      if (!header.includes("Path:audio")) return;
      chunks.push(view.subarray(2 + headerLength));
    });
    socket.addEventListener("close", (event) => {
      notes.push(`close:${(event && event.code) || 0}:${String((event && event.reason) || "").slice(0, 40)}`);
      clearTimeout(timer);
      resolve();
    });
    socket.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new ProviderError("edge-tts", 0, "the voice socket failed", 0));
    });
  });

  const stamp = new Date().toISOString();
  socket.send(
    `X-Timestamp:${stamp}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n` +
      '{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}'
  );
  const ssml =
    `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='${edgeLangTag(voice)}'>` +
    `<voice name='${voice}'><prosody pitch='+0Hz' rate='${rate}' volume='+0%'>${escapeXml(text)}</prosody></voice></speak>`;
  socket.send(`X-RequestId:${id}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${stamp}Z\r\nPath:ssml\r\n\r\n${ssml}`);

  try {
    await finished;
  } finally {
    try {
      socket.close();
    } catch {
      // The socket may already be gone.
    }
  }
  const total = chunks.reduce((sum, item) => sum + item.length, 0);
  if (!total) {
    throw new ProviderError("edge-tts", 0, `EDGE-NOAUDIO via=${opened.via} text=${textSeen} bin=${binSeen} :: ${notes.slice(-4).join(" | ").slice(0, 500)}`, 0);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const item of chunks) {
    bytes.set(item, at);
    at += item.length;
  }
  return bytes;
}

// Natural speech from the free Edge voices. rate "+0%" is unhurried; a small
// negative value slows it further.
export async function edgeSynthesize({ text, voice, rate = "-4%" }) {
  const parts = splitForSpeech(text);
  if (!parts.length) throw new ProviderError("edge-tts", 0, "no text", 0);
  const buffers = [];
  for (const part of parts) {
    buffers.push(await edgeOnce(part, voice, rate));
  }
  const total = buffers.reduce((sum, item) => sum + item.length, 0);
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const item of buffers) {
    bytes.set(item, at);
    at += item.length;
  }
  return { bytes, model: `edge:${voice}`, mimeType: "audio/mpeg" };
}

async function googleVoice(text, lang) {
  const code = VOICE_LANGS[lang] || "en";
  const parts = chunkText(text);
  const buffers = [];
  for (const part of parts) {
    const url = `https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=${code}&q=${encodeURIComponent(part)}`;
    const res = await fetch(url, {
      headers: { "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36" },
    });
    if (!res.ok) throw new ProviderError("google-tts", res.status, `translate voice refused ${code}`, 0);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length < 200) throw new ProviderError("google-tts", 0, "translate voice returned no audio", 0);
    buffers.push(bytes);
  }
  const total = buffers.reduce((sum, item) => sum + item.length, 0);
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const item of buffers) {
    bytes.set(item, at);
    at += item.length;
  }
  return { bytes, model: `google-tts:${code}`, mimeType: "audio/mpeg" };
}

export function ttsAvailable(env) {
  return Boolean(env && env.AI && typeof env.AI.run === "function");
}

async function audioBytes(value) {
  if (!value) return null;
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (typeof value === "string") return base64ToBytes(value);
  if (typeof value.getReader === "function") return new Uint8Array(await new Response(value).arrayBuffer());
  if (typeof ReadableStream !== "undefined" && value instanceof ReadableStream) {
    return new Uint8Array(await new Response(value).arrayBuffer());
  }
  if (typeof value.arrayBuffer === "function") return new Uint8Array(await value.arrayBuffer());
  if (value.byteLength) return new Uint8Array(value.buffer || value);
  return null;
}

/**
 * @param {"voice"|"audio"} format voice = ogg/opus for a Telegram voice bubble,
 *   audio = mp3 for an audio file.
 * @returns {Promise<{bytes: Uint8Array, model: string, mimeType: string}>}
 */
export async function synthesize(env, { text, format = "audio", speaker = TTS_VOICE, lang = "en" }) {
  const prompt = String(text || "").slice(0, 1000).trim();
  if (!prompt) throw new ProviderError("workers-ai", 0, "no text", 0);
  // Edge's neural voices are wired and their token is accepted, but the service
  // ends the turn without handing the audio frames to a Worker socket, so this
  // stays behind a switch instead of costing every voice message a failed try.
  // Flip EDGE_VOICE=on once a transport delivers the audio.
  if (env && env.EDGE_VOICE === "on") {
    const edgeVoice = /^[a-z]{2,3}-[A-Z]{2}-/.test(String(speaker || "")) ? speaker : EDGE_VOICES[lang] || EDGE_VOICES.en;
    try {
      return await edgeSynthesize({ text: prompt, voice: edgeVoice });
    } catch (err) {
      console.error("edge voice failed", String((err && err.message) || err).slice(0, 120));
    }
  }
  // Any language but English leaves aura behind for the free translate voice.
  if (lang && lang !== "en") return googleVoice(prompt, lang);
  if (!ttsAvailable(env)) throw new ProviderError("workers-ai", 0, "the AI binding is not configured", 0);
  const voice = format === "voice";
  const mimeType = voice ? "audio/ogg" : "audio/mpeg";

  let last = null;
  for (const model of TTS_MODELS) {
    try {
      // aura answers with a binary body, not JSON, so ask for the raw response.
      const out = await env.AI.run(
        model,
        {
          text: prompt,
          speaker,
          encoding: voice ? "opus" : "mp3",
          // mp3 takes no container; ogg is what Telegram wants for a voice bubble.
          ...(voice ? { container: "ogg" } : {}),
        },
        { returnRawResponse: true }
      );
      const header = out && out.headers && typeof out.headers.get === "function" ? out.headers.get("content-type") : null;
      let body = out;
      if (
        out &&
        typeof out === "object" &&
        !out.headers &&
        typeof out.arrayBuffer !== "function" &&
        typeof out.getReader !== "function"
      ) {
        body = out.audio || (out.result && out.result.audio) || out;
      }
      const bytes = await audioBytes(body);
      if (bytes && bytes.length > 100) {
        return { bytes, model, mimeType: header && header.startsWith("audio/") ? header.split(";")[0] : mimeType };
      }
      last = new ProviderError("workers-ai", 0, `${model} returned no audio`, 0);
    } catch (err) {
      last = err;
    }
  }
  throw last || new ProviderError("workers-ai", 0, "no text-to-speech model answered", 0);
}

export function base64ToBytes(value) {
  const binary = atob(String(value).replace(/^data:[^,]+,/, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// Workers AI as a text provider: same binding the voice features use, so a
// Worker with no Groq or Gemini key still answers.
const WORKERS_AI_CHAT = [
  "@cf/meta/llama-3.1-8b-instruct",
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  "@cf/mistralai/mistral-small-3.1-24b-instruct",
];
async function workersAi(env, { messages, maxTokens }) {
  if (!(env && env.AI && typeof env.AI.run === "function")) {
    throw new ProviderError("workers-ai", 0, "the AI binding is not configured", 0);
  }
  let last = null;
  for (const model of WORKERS_AI_CHAT) {
    try {
      const out = await env.AI.run(model, {
        messages,
        max_tokens: Math.min(Number(maxTokens) || 900, 1200),
      });
      const text = out && (out.response || out.result || (out.choices && out.choices[0] && out.choices[0].message && out.choices[0].message.content));
      if (text) return { text: String(text), model };
      last = new ProviderError("workers-ai", 0, `${model} returned no text`, 0);
    } catch (err) {
      last = err instanceof ProviderError ? err : new ProviderError("workers-ai", err && err.status, err && err.message, 0);
    }
  }
  throw last || new ProviderError("workers-ai", 0, "no Workers AI model answered", 0);
}

const RUNNERS = { groq, gemini, "workers-ai": workersAi, pollinations, llm7, compat };

async function callProvider(name, env, payload) {
  const runner = RUNNERS[name];
  if (!runner) throw new ProviderError(name, 0, "unknown provider", 0);
  return runner(env, payload);
}

// Which provider answered, kept so the answer can always be named. The console
// line is the durable log (wrangler tail); the counter is what a stats command
// can show without spending a KV write per reply.
const providerCounts = Object.create(null);
export function recordProvider(name, tries) {
  providerCounts[name] = (providerCounts[name] || 0) + 1;
  try {
    console.log(JSON.stringify({ evt: "ai.answered", provider: name, tries: tries || 1 }));
  } catch {
    /* logging never breaks a reply */
  }
}
export function providerReport() {
  return { ...providerCounts };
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
        recordProvider(name, attempts.length);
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
