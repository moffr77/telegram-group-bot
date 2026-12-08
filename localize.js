// localize.js
// The one place a message leaves the bot in the chat's language.
//
// telegram.js sends every outgoing call through here, so a reply, a caption, a
// button label or an edited menu all get translated the same way, no matter
// which part of the code wrote them. Anything the phrase table does not know
// (an AI answer already in Arabic, a product name, a number) is passed through
// untouched.
import { localizeBlock, localizeLine } from "./i18n-phrases.js";
import { langOf } from "./i18n.js";
import { getSettings } from "./settings.js";

const CACHE = new Map();
const TTL = 60000;

export function invalidateChatLang(chatId) {
  CACHE.delete(String(chatId));
}

// The language a chat reads in, cached for a minute so a burst of messages does
// not read the same KV key over and over. Switched-off chats cost nothing.
export async function chatLang(env, chatId) {
  const id = String(chatId);
  const hit = CACHE.get(id);
  const now = Date.now();
  if (hit && now - hit.at < TTL) return hit.lang;
  let lang = "en";
  try {
    lang = langOf(await getSettings(env, id));
  } catch {
    lang = "en";
  }
  CACHE.set(id, { lang, at: now });
  return lang;
}

// "😂 <english line>" and "• <english line>" have to translate the line, not the
// emoji in front of it, so the decoration is peeled off and put back.
export function localizeLineFor(lang, line) {
  if (!lang || lang === "en") return line;
  const text = String(line);
  const direct = localizeLine(lang, text);
  if (direct !== text) return direct;
  // "🅰️ 🌧️ it rains every weekend" carries two leading tokens: one decoration
  // and one that is part of the phrase table key. Peel one token at a time and
  // try again instead of stripping all of them at once.
  const tokens = text.split(" ");
  for (let drop = 1; drop <= 3 && drop < tokens.length; drop += 1) {
    const head = tokens.slice(0, drop);
    if (head.some((token) => /[\p{L}\p{N}]/u.test(token))) break;
    const rest = tokens.slice(drop).join(" ");
    if (!rest) break;
    const inner = localizeLine(lang, rest);
    if (inner !== rest) return `${head.join(" ")} ${inner}`;
  }
  return text;
}

export function localizeFor(lang, text) {
  if (!lang || lang === "en" || !text) return text;
  const whole = String(text);
  // A block that is one table entry (a help card, a welcome text) translates as
  // a unit, because its key was built with the line breaks in it.
  const asBlock = localizeBlock(lang, whole);
  if (asBlock !== whole) return asBlock;
  return whole
    .split("\n")
    .map((line) => localizeLineFor(lang, line))
    .join("\n");
}

function localizeMarkup(lang, markup) {
  if (!markup || !Array.isArray(markup.inline_keyboard)) return markup;
  return {
    ...markup,
    inline_keyboard: markup.inline_keyboard.map((row) =>
      Array.isArray(row) ? row.map((button) => (button && button.text ? { ...button, text: localizeFor(lang, button.text) } : button)) : row
    ),
  };
}

// Applied to every outgoing Telegram call. Only touches text, captions and
// button labels, and only for a chat that is not reading English.
export async function localizePayload(env, method, payload) {
  const body = payload || {};
  const chatId = body.chat_id;
  if (chatId == null) return body;
  if (!body.text && !body.caption && !body.reply_markup) return body;
  const lang = await chatLang(env, chatId);
  if (lang === "en") return body;
  const next = { ...body };
  if (next.text) next.text = localizeFor(lang, next.text);
  if (next.caption) next.caption = localizeFor(lang, next.caption);
  if (next.reply_markup) next.reply_markup = localizeMarkup(lang, next.reply_markup);
  return next;
}
