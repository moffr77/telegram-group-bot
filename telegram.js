import { MIME_PNG, PHOTO_FILE_NAME } from "./providers.js";
// telegram.js
// Minimal Telegram Bot API client. No dependencies, runs in Cloudflare Workers.

import { localizePayload } from "./localize.js";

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
  // Every outgoing message passes through here, so this is where a chat that
  // reads Arabic gets Arabic, whichever part of the code wrote the line.
  const body = await localizePayload(env, method, payload);
  const res = await fetch(`${apiBase(env)}/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body || {}),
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

export async function answerCallbackQuery(env, callbackQueryId, text, showAlert = false) {
  try {
    await api(env, "answerCallbackQuery", {
      callback_query_id: callbackQueryId,
      ...(text ? { text } : {}),
      ...(showAlert ? { show_alert: true } : {}),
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

export async function promoteChatMember(env, chatId, userId, rights = {}) {
  return api(env, "promoteChatMember", { chat_id: chatId, user_id: userId, ...rights });
}

export async function demoteChatMember(env, chatId, userId) {
  return api(env, "promoteChatMember", {
    chat_id: chatId,
    user_id: userId,
    is_anonymous: false,
    can_manage_chat: false,
    can_delete_messages: false,
    can_manage_video_chats: false,
    can_restrict_members: false,
    can_promote_members: false,
    can_change_info: false,
    can_invite_users: false,
    can_pin_messages: false,
    can_manage_topics: false,
  });
}

export async function setChatAdministratorCustomTitle(env, chatId, userId, title) {
  return api(env, "setChatAdministratorCustomTitle", { chat_id: chatId, user_id: userId, custom_title: title });
}

export async function getChatMemberCount(env, chatId) {
  return api(env, "getChatMemberCount", { chat_id: chatId });
}

export async function getMe(env) {
  return api(env, "getMe", {});
}

// Audio uploads go through multipart form data. Telegram takes MP3 for
// sendAudio and OGG/OPUS for sendVoice, so the caller picks the method.
async function upload(env, method, chatId, bytes, { field, filename, mimeType, extra = {} }) {
  const form = new FormData();
  form.append("chat_id", String(chatId));
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined || value === null || value === "") continue;
    form.append(key, typeof value === "string" ? value : JSON.stringify(value));
  }
  form.append(field, new Blob([bytes], { type: mimeType }), filename);
  const res = await fetch(`${apiBase(env)}/bot${botToken(env)}/${method}`, { method: "POST", body: form });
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

export function sendDocumentBytes(env, chatId, bytes, options = {}) {
  const { filename = "export.csv", mimeType = "text/csv", caption } = options;
  return upload(env, "sendDocument", chatId, bytes, {
    field: "document",
    filename,
    mimeType,
    extra: { caption: caption ? String(caption).slice(0, 900) : "" },
  });
}

export function sendAudio(env, chatId, bytes, options = {}) {
  const { filename = "announcement.mp3", mimeType = "audio/mpeg", title, caption, replyTo } = options;
  return upload(env, "sendAudio", chatId, bytes, {
    field: "audio",
    filename,
    mimeType,
    extra: {
      title: title ? String(title).slice(0, 64) : "",
      caption: caption ? String(caption).slice(0, 900) : "",
      reply_parameters: replyTo ? { message_id: replyTo, allow_sending_without_reply: true } : undefined,
    },
  });
}

export function sendVoice(env, chatId, bytes, options = {}) {
  const { filename = "voice.ogg", mimeType = "audio/ogg", caption, replyTo } = options;
  return upload(env, "sendVoice", chatId, bytes, {
    field: "voice",
    filename,
    mimeType,
    extra: {
      caption: caption ? String(caption).slice(0, 900) : "",
      reply_parameters: replyTo ? { message_id: replyTo, allow_sending_without_reply: true } : undefined,
    },
  });
}

export async function getFile(env, fileId) {
  return api(env, "getFile", { file_id: fileId });
}

// Where a file Telegram told us about can be downloaded from.
export function fileUrl(env, filePath) {
  return `${apiBase(env)}/file/bot${botToken(env)}/${filePath}`;
}

// A member's newest profile photo, as a file_id we can post. Null when they
// hide their photos or Telegram says no; that is never an error.
export async function newestProfilePhoto(env, userId) {
  try {
    const out = await api(env, "getUserProfilePhotos", { user_id: userId, limit: 1 });
    const photo = out && out.photos && out.photos[0];
    if (!photo || !photo.length) return null;
    return photo[photo.length - 1].file_id;
  } catch {
    return null;
  }
}

// Download a file the user sent us (a photo to read, a PDF to search) as bytes.
export async function downloadFile(env, fileId) {
  const info = await getFile(env, fileId);
  if (!info || !info.file_path) return null;
  const token = botToken(env);
  const res = await fetch(`https://api.telegram.org/file/bot${token}/${info.file_path}`);
  if (!res.ok) return null;
  return new Uint8Array(await res.arrayBuffer());
}

// Post an image we made ourselves: a multipart upload, because Telegram takes
// bytes here and a data: URI is not a photo.
export async function sendPhotoBytes(env, chatId, bytes, { caption, mimeType = MIME_PNG, replyTo, fileName = PHOTO_FILE_NAME } = {}) {
  const token = botToken(env);
  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append("photo", new Blob([bytes], { type: mimeType }), fileName);
  if (caption) {
    form.append("caption", String(caption).slice(0, 1024));
    form.append("parse_mode", "HTML");
  }
  if (replyTo) form.append("reply_parameters", JSON.stringify({ message_id: replyTo, allow_sending_without_reply: true }));
  const res = await fetch(`${apiBase(env)}/bot${token}/sendPhoto`, { method: "POST", body: form });
  const raw = await res.text();
  let data = null;
  try {
    data = raw ? JSON.parse(raw) : null;
  } catch {
    data = null;
  }
  if (!res.ok || !data || data.ok === false) throw new TelegramError("sendPhoto", res.status, raw.slice(0, 400));
  return data.result;
}

export async function sendPhoto(env, chatId, photo, { caption, parseMode = "HTML", replyTo, replyMarkup } = {}) {
  return api(env, "sendPhoto", {
    chat_id: chatId,
    photo,
    ...(caption ? { caption: String(caption).slice(0, 1024) } : {}),
    ...(parseMode ? { parse_mode: parseMode } : {}),
    ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  });
}
