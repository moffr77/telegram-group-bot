// telegram.js
// Minimal Telegram Bot API client. No dependencies, works in Cloudflare Workers.

const DEFAULT_API_BASE = "https://api.telegram.org";

export class TelegramError extends Error {
  constructor(method, status, body) {
    super(`Telegram ${method} failed: ${status} ${body}`);
    this.name = "TelegramError";
    this.method = method;
    this.status = status;
    this.body = body;
  }
}

function apiBase(env) {
  // TELEGRAM_API_BASE exists so the bot can be tested against a local mock.
  return (env && env.TELEGRAM_API_BASE) || DEFAULT_API_BASE;
}

export function botToken(env) {
  const token = env && env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    throw new TelegramError(
      "config",
      0,
      "TELEGRAM_BOT_TOKEN is not set. Run: npx wrangler secret put TELEGRAM_BOT_TOKEN"
    );
  }
  return token;
}

export async function api(env, method, payload, opts = {}) {
  const token = botToken(env);
  const url = `${apiBase(env)}/bot${token}/${method}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload || {}),
    signal: opts.signal,
  });
  const raw = await res.text();
  let data = null;
  try {
    data = raw ? JSON.parse(raw) : null;
  } catch {
    data = null;
  }
  if (!res.ok || !data || data.ok === false) {
    throw new TelegramError(method, res.status, raw.slice(0, 400));
  }
  return data.result;
}

// Telegram caps a message at 4096 characters. Split on newlines when we can,
// hard-split only when a single line is longer than the limit.
export function splitText(text, limit = 4000) {
  const clean = String(text == null ? "" : text).trim();
  if (!clean) return [];
  if (clean.length <= limit) return [clean];

  const chunks = [];
  let rest = clean;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n", limit);
    if (cut < limit * 0.6) {
      cut = rest.lastIndexOf(" ", limit);
    }
    if (cut < limit * 0.6) {
      cut = limit;
    }
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks.filter(Boolean);
}

export async function sendMessage(env, chatId, text, extra = {}) {
  const parts = splitText(text);
  if (!parts.length) return [];
  const sent = [];
  for (let i = 0; i < parts.length; i += 1) {
    const payload = {
      chat_id: chatId,
      text: parts[i],
      disable_web_page_preview: true,
      ...extra,
    };
    // Only the first chunk replies to the user's message.
    if (i > 0 && payload.reply_parameters) delete payload.reply_parameters;
    sent.push(await api(env, "sendMessage", payload));
  }
  return sent;
}

export async function sendChatAction(env, chatId, action = "typing") {
  try {
    await api(env, "sendChatAction", { chat_id: chatId, action });
  } catch {
    // Typing indicators are cosmetic: never fail a reply because of one.
  }
}

export async function answerCallbackQuery(env, callbackQueryId, text) {
  try {
    await api(env, "answerCallbackQuery", {
      callback_query_id: callbackQueryId,
      ...(text ? { text } : {}),
    });
  } catch {
    // Ignore: the button press already registered on the user's side.
  }
}

export async function editMessageText(env, chatId, messageId, text, extra = {}) {
  return api(env, "editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text,
    disable_web_page_preview: true,
    ...extra,
  });
}

export async function getMe(env) {
  return api(env, "getMe", {});
}
