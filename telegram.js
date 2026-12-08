// telegram.js
// Minimal Telegram Bot API client. No dependencies, runs in Cloudflare Workers.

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

export async function api(env, method, payload) {
  const token = botToken(env);
  const res = await fetch(`${apiBase(env)}/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload || {}),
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

// Telegram caps a message at 4096 characters. Split on newlines when we can.
export function splitText(text, limit = 3900) {
  const clean = String(text == null ? "" : text).trim();
  if (!clean) return [];
  if (clean.length <= limit) return [clean];

  const chunks = [];
  let rest = clean;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n", limit);
    if (cut < limit * 0.6) cut = rest.lastIndexOf(" ", limit);
    if (cut < limit * 0.6) cut = limit;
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
    const payload = { chat_id: chatId, text: parts[i], ...extra };
    if (i > 0) {
      delete payload.reply_parameters;
      delete payload.reply_markup;
    }
    sent.push(await api(env, "sendMessage", payload));
  }
  return sent;
}

export async function sendChatAction(env, chatId, action = "typing") {
  try {
    await api(env, "sendChatAction", { chat_id: chatId, action });
  } catch {
    // Cosmetic only.
  }
}

export async function answerCallbackQuery(env, callbackQueryId, text) {
  try {
    await api(env, "answerCallbackQuery", {
      callback_query_id: callbackQueryId,
      ...(text ? { text } : {}),
    });
  } catch {
    // Ignore.
  }
}

export async function editMessageText(env, chatId, messageId, text, extra = {}) {
  return api(env, "editMessageText", { chat_id: chatId, message_id: messageId, text, ...extra });
}

export async function deleteMessage(env, chatId, messageId) {
  return api(env, "deleteMessage", { chat_id: chatId, message_id: messageId });
}

export async function restrictChatMember(env, chatId, userId, permissions, untilDate) {
  return api(env, "restrictChatMember", {
    chat_id: chatId,
    user_id: userId,
    permissions: permissions || {
      can_send_messages: false,
      can_send_audios: false,
      can_send_documents: false,
      can_send_photos: false,
      can_send_videos: false,
      can_send_video_notes: false,
      can_send_voice_notes: false,
      can_send_polls: false,
      can_send_other_messages: false,
      can_add_web_page_previews: false,
      can_change_info: false,
      can_invite_users: false,
      can_pin_messages: false,
      can_manage_topics: false,
    },
    ...(untilDate ? { until_date: untilDate } : {}),
  });
}

export async function unrestrictChatMember(env, chatId, userId) {
  return restrictChatMember(
    env,
    chatId,
    userId,
    {
      can_send_messages: true,
      can_send_audios: true,
      can_send_documents: true,
      can_send_photos: true,
      can_send_videos: true,
      can_send_video_notes: true,
      can_send_voice_notes: true,
      can_send_polls: true,
      can_send_other_messages: true,
      can_add_web_page_previews: true,
      can_invite_users: true,
    },
    null
  );
}

export async function banChatMember(env, chatId, userId, untilDate) {
  return api(env, "banChatMember", {
    chat_id: chatId,
    user_id: userId,
    ...(untilDate ? { until_date: untilDate } : {}),
  });
}

export async function unbanChatMember(env, chatId, userId) {
  return api(env, "unbanChatMember", { chat_id: chatId, user_id: userId, only_if_banned: true });
}

export async function pinChatMessage(env, chatId, messageId, notify = false) {
  return api(env, "pinChatMessage", {
    chat_id: chatId,
    message_id: messageId,
    disable_notification: !notify,
  });
}

export async function getChatMember(env, chatId, userId) {
  return api(env, "getChatMember", { chat_id: chatId, user_id: userId });
}

export async function getChatAdministrators(env, chatId) {
  return api(env, "getChatAdministrators", { chat_id: chatId });
}

export async function getChatMemberCount(env, chatId) {
  return api(env, "getChatMemberCount", { chat_id: chatId });
}

export async function getMe(env) {
  return api(env, "getMe", {});
}
