// index.js
// Group-management bot for Telegram, running as a Cloudflare Worker.
//
// What it does: welcome messages, anti-spam and anti-link with warn -> mute ->
// ban, admin commands (/ban /mute /warn /kick /pin /del), and AI features
// (/ask, replies when mentioned, /summary of the last 100 messages).
// Per-group settings live in the KV namespace bound as STATE.
//
// Required secrets: TELEGRAM_BOT_TOKEN, GROQ_API_KEY, GEMINI_API_KEY (the last
// two are the model chain; keyless routes take over if they are missing).

import * as tg from "./telegram.js";
import { AllProvidersFailed, describeAttempts, runChat } from "./providers.js";
import {
  addStrike,
  appendLog,
  clearStrikes,
  getMember,
  getSettings,
  getStrikes,
  isAdminMember,
  markOnce,
  readLog,
  saveSettings,
} from "./settings.js";
import {
  displayName,
  escapeHtml,
  escalationFor,
  extractLinks,
  findBannedWord,
  isAllowedHost,
  mention,
  noteMessageForFlood,
} from "./moderation.js";
import { ask, summarize } from "./ai.js";

const HELP_TEXT = [
  "أوامر الأعضاء:",
  "/ask سؤالك — أسأل الذكاء الاصطناعي",
  "/summary — ملخص آخر 100 رسالة (للأدمن)",
  "/id — رقم الجروب ورقمك",
  "/help — الرسالة دي",
  "",
  "أوامر الأدمن:",
  "/ban /kick /mute /unmute /warn /warns /resetwarns",
  "/pin /del — بالرد على الرسالة",
  "/settings — إعدادات الجروب",
  "/welcome on|off — رسالة الترحيب",
  "/setwelcome النص — تعديل رسالة الترحيب",
  "/antilink on|off — منع اللينكات",
  "/allow example.com — استثناء دومين",
  "/antispam on|off — منع السبام",
  "/setflood 6 10 — عدد الرسايل في كام ثانية",
  "/addword كلمة — كلمة ممنوعة",
  "/words — الكلمات الممنوعة",
  "/setlimits mute=3 ban=5 minutes=60",
].join("\n");

const WELCOME_PLACEHOLDERS = "{name}, {chat}, {id}, {count}";

let botCache = null;
async function botInfo(env) {
  if (botCache && botCache.token === env.TELEGRAM_BOT_TOKEN) return botCache.info;
  const info = await tg.getMe(env);
  botCache = { token: env.TELEGRAM_BOT_TOKEN, info };
  return info;
}

function html(body, status = 200) {
  return new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
      return json({
        ok: true,
        service: "telegram-group-bot",
        token_configured: Boolean(env.TELEGRAM_BOT_TOKEN),
        webhook_secret: Boolean(env.TELEGRAM_WEBHOOK_SECRET),
        groq: Boolean(env.GROQ_API_KEY),
        gemini: Boolean(env.GEMINI_API_KEY),
        state: env.STATE ? "kv" : "memory",
      });
    }

    if (request.method === "POST" && url.pathname === "/telegram/webhook") {
      if (env.TELEGRAM_WEBHOOK_SECRET) {
        const got = request.headers.get("x-telegram-bot-api-secret-token");
        if (got !== env.TELEGRAM_WEBHOOK_SECRET) return html("forbidden", 403);
      }
      let update;
      try {
        update = await request.json();
      } catch {
        return html("bad request", 400);
      }
      ctx.waitUntil(
        handleUpdate(update, env).catch((err) => {
          console.error("handleUpdate failed", err && err.stack ? err.stack : err);
        })
      );
      return html("ok");
    }

    return html("not found", 404);
  },
};

async function handleUpdate(update, env) {
  if (!update) return;
  const firstSeen = await markOnce(env, `u:${update.update_id}`);
  if (!firstSeen) return;

  if (update.callback_query) return handleCallback(update.callback_query, env);
  if (update.message) return handleMessage(update.message, env);
}

const rightsNotified = new Map();

async function warnRights(env, chatId) {
  const now = Date.now();
  const last = rightsNotified.get(chatId) || 0;
  if (now - last < 10 * 60 * 1000) return;
  rightsNotified.set(chatId, now);
  await tg
    .sendMessage(
      env,
      chatId,
      "مش قادر أنفذ: محتاج أكون أدمن في الجروب بصلاحيات الحذف والحظر والكتم."
    )
    .catch(() => {});
}

async function handleMessage(message, env) {
  const chat = message.chat;
  const chatId = chat.id;
  const isGroup = chat.type === "group" || chat.type === "supergroup";
  const from = message.from || {};

  if (Array.isArray(message.new_chat_members) && message.new_chat_members.length) {
    return onJoin(message, env);
  }

  const text = typeof message.text === "string" ? message.text : typeof message.caption === "string" ? message.caption : "";

  if (text.startsWith("/")) {
    return onCommand(message, env, text);
  }

  if (isGroup) {
    const violated = await moderate(message, env);
    if (violated) return;
  }

  if (isGroup && text) {
    await appendLog(env, chatId, {
      ts: (message.date || Math.floor(Date.now() / 1000)) * 1000,
      userId: from.id,
      name: displayName(from),
      text: text.slice(0, 600),
    });
  }

  if (isGroup) {
    await maybeAnswerMention(message, env, text);
  }
}

// --- welcome -----------------------------------------------------------------

async function onJoin(message, env) {
  const chat = message.chat;
  const settings = await getSettings(env, chat.id);
  if (!settings.welcome.enabled) return;

  let count = "";
  try {
    count = String(await tg.getChatMemberCount(env, chat.id));
  } catch {
    count = "";
  }

  for (const member of message.new_chat_members) {
    if (member.is_bot) continue;
    const rendered = String(settings.welcome.text)
      .replaceAll("{name}", displayName(member))
      .replaceAll("{chat}", chat.title || "الجروب")
      .replaceAll("{id}", String(member.id))
      .replaceAll("{count}", count);

    await tg
      .sendMessage(env, chat.id, rendered, {
        parse_mode: "HTML",
        reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
      })
      .catch((err) => console.error("welcome failed", err && err.message));
  }
}

// --- moderation --------------------------------------------------------------

async function moderate(message, env) {
  const chatId = message.chat.id;
  const from = message.from || {};
  if (!from.id || from.is_bot) return false;

  const settings = await getSettings(env, chatId);
  if (!settings.antilink.enabled && !settings.antispam.enabled) return false;

  const member = await getMember(env, chatId, from.id, tg.getChatMember);
  if (isAdminMember(member)) return false;
  if (member && (member.status === "left" || member.status === "kicked")) return false;

  const text = typeof message.text === "string" ? message.text : typeof message.caption === "string" ? message.caption : "";
  let reason = null;

  if (settings.antilink.enabled) {
    const links = extractLinks(message);
    const blocked = links.filter((link) => !isAllowedHost(link, settings.antilink.allowDomains));
    if (blocked.length) reason = `ممنوع تبعت لينك (${escapeHtml(blocked[0].slice(0, 60))})`;
  }

  if (!reason && settings.antispam.enabled) {
    const banned = findBannedWord(text, settings.antispam.bannedWords);
    if (banned) reason = `كلمة ممنوعة: ${escapeHtml(banned)}`;
    if (!reason && settings.antispam.blockForwards && message.forward_origin) {
      reason = "ممنوع تعيد توجيه رسايل من قنوات";
    }
    if (!reason) {
      const hits = noteMessageForFlood(chatId, from.id, settings.antispam.floodSeconds);
      if (hits > Number(settings.antispam.floodMessages)) {
        reason = `بتبعت رسايل كتير بسرعة (${hits} في ${settings.antispam.floodSeconds} ثانية)`;
      }
    }
  }

  if (!reason) return false;
  await applyStrike(message, env, settings, reason);
  return true;
}

async function applyStrike(message, env, settings, reason) {
  const chatId = message.chat.id;
  const user = message.from;

  await tg.deleteMessage(env, chatId, message.message_id).catch(() => warnRights(env, chatId));

  const strikes = await addStrike(env, chatId, user.id);
  const decision = escalationFor(strikes, settings.escalation);

  if (decision.action === "mute") {
    const minutes = Number(settings.escalation.muteMinutes) || 60;
    const until = Math.floor(Date.now() / 1000) + minutes * 60;
    await tg.restrictChatMember(env, chatId, user.id, null, until).catch(() => warnRights(env, chatId));
  } else if (decision.action === "ban") {
    await tg.banChatMember(env, chatId, user.id).catch(() => warnRights(env, chatId));
  }

  await tg
    .sendMessage(env, chatId, `${mention(user)}\n${reason}\n${decision.text}`, { parse_mode: "HTML" })
    .catch(() => {});
}

// --- AI ----------------------------------------------------------------------

const aiCooldown = new Map();

function cooling(key, ms) {
  const now = Date.now();
  const last = aiCooldown.get(key) || 0;
  if (now - last < ms) return Math.ceil((ms - (now - last)) / 1000);
  aiCooldown.set(key, now);
  if (aiCooldown.size > 500) aiCooldown.clear();
  return 0;
}

// Every AI call goes through here, so a dead chain always ends in a clear
// message instead of silence.
async function safeAI(env, chatId, call) {
  await tg.sendChatAction(env, chatId, "typing").catch(() => {});
  try {
    return await call();
  } catch (err) {
    if (err instanceof AllProvidersFailed) {
      const diag = env.SHOW_DIAGNOSTICS === "1" ? `\n\n${describeAttempts(err.attempts)}` : "";
      await tg
        .sendMessage(env, chatId, `الموديلات مش متاحة دلوقتي، جرّب بعد دقيقة.${diag}`)
        .catch(() => {});
      return null;
    }
    console.error("ai call failed", err && err.stack ? err.stack : err);
    await tg.sendMessage(env, chatId, "حصل خطأ غير متوقع وأنا بجهز الرد. جرّب تاني.").catch(() => {});
    return null;
  }
}

async function maybeAnswerMention(message, env, text) {
  if (!text) return;
  const settings = await getSettings(env, message.chat.id);
  if (!settings.ai.enabled || !settings.ai.replyOnMention) return;

  let bot;
  try {
    bot = await botInfo(env);
  } catch {
    return;
  }

  const handle = bot.username ? `@${bot.username.toLowerCase()}` : null;
  const entities = message.entities || [];
  const mentionedByEntity = entities.some((e) => {
    if (e.type !== "mention" || !handle) return false;
    return text.slice(e.offset, e.offset + e.length).toLowerCase() === handle;
  });
  const replyToBot = message.reply_to_message && message.reply_to_message.from && message.reply_to_message.from.id === bot.id;
  if (!mentionedByEntity && !replyToBot) return;

  const wait = cooling(`ai:${message.chat.id}:${message.from.id}`, 4000);
  if (wait) return;

  const question = (handle ? text.replace(new RegExp(handle, "gi"), "") : text).trim() || "قول أهلاً وقولي أقدر أساعدك في إيه.";
  const entries = await readLog(env, message.chat.id, 10);
  const result = await safeAI(env, chatId, () =>
    ask(env, { question, entries, preferred: settings.ai.provider })
  );

  if (result) {
    await tg
      .sendMessage(env, message.chat.id, result.text, {
        reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
      })
      .catch(() => {});
  }
}

// --- commands ----------------------------------------------------------------

function parseCommand(text) {
  const match = text.match(/^\/([A-Za-z0-9_]+)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/);
  if (!match) return null;
  return { name: match[1].toLowerCase(), target: match[2] || null, args: (match[3] || "").trim() };
}

function targetUser(message) {
  if (message.reply_to_message && message.reply_to_message.from) return message.reply_to_message.from;
  const parts = (message.text || "").trim().split(/\s+/);
  const arg = parts[1];
  if (arg && /^\d{5,}$/.test(arg)) return { id: Number(arg), first_name: arg };
  return null;
}

async function requireAdmin(message, env) {
  const member = await getMember(env, message.chat.id, message.from.id, tg.getChatMember);
  return isAdminMember(member);
}

function replyParams(message) {
  return { reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true } };
}

async function onCommand(message, env, text) {
  const chatId = message.chat.id;
  const parsed = parseCommand(text);
  if (!parsed) return;

  const { name, args } = parsed;
  const isGroup = message.chat.type === "group" || message.chat.type === "supergroup";

  if (name === "start" || name === "help") {
    await tg.sendMessage(env, chatId, HELP_TEXT, replyParams(message));
    return;
  }

  if (name === "id") {
    await tg.sendMessage(
      env,
      chatId,
      `الجروب: ${chatId}\nحسابك: ${message.from.id}${message.from.username ? ` (@${message.from.username})` : ""}`,
      replyParams(message)
    );
    return;
  }

  if (name === "ask") {
    if (!args) {
      await tg.sendMessage(env, chatId, "اكتب سؤالك بعد الأمر: /ask يعني إيه DNS؟", replyParams(message));
      return;
    }
    const wait = cooling(`ask:${chatId}:${message.from.id}`, 5000);
    if (wait) {
      await tg.sendMessage(env, chatId, `استنى ${wait} ثانية قبل سؤال تاني.`, replyParams(message));
      return;
    }
    const settings = await getSettings(env, chatId);
    if (!settings.ai.enabled) {
      await tg.sendMessage(env, chatId, "الذكاء الاصطناعي مقفول في الجروب ده.", replyParams(message));
      return;
    }
    const entries = await readLog(env, chatId, 10);
    const result = await safeAI(env, chatId, () =>
      ask(env, { question: args, entries, preferred: settings.ai.provider })
    );
    if (result) await tg.sendMessage(env, chatId, result.text, replyParams(message)).catch(() => {});
    return;
  }

  if (name === "summary") {
    if (!(await requireAdmin(message, env))) {
      await tg.sendMessage(env, chatId, "الأمر ده للأدمن بس.", replyParams(message));
      return;
    }
    const wait = cooling(`summary:${chatId}`, 60000);
    if (wait) {
      await tg.sendMessage(env, chatId, `الملخص اتعمل قريب، استنى ${wait} ثانية.`, replyParams(message));
      return;
    }
    const entries = await readLog(env, chatId, 100);
    if (entries.length < 3) {
      await tg.sendMessage(env, chatId, "مفيش رسايل كفاية ألخصها لسه.", replyParams(message));
      return;
    }
    const settings = await getSettings(env, chatId);
    const result = await safeAI(env, chatId, () =>
      summarize(env, { entries, preferred: settings.ai.provider })
    );
    if (result) {
      await tg.sendMessage(env, chatId, `ملخص آخر ${entries.length} رسالة:\n\n${result.text}`, replyParams(message)).catch(() => {});
    }
    return;
  }

  // Everything below is admin-only and group-only.
  const adminCommands = new Set([
    "settings",
    "welcome",
    "setwelcome",
    "antilink",
    "allow",
    "unallow",
    "antispam",
    "setflood",
    "addword",
    "delword",
    "words",
    "setlimits",
    "ban",
    "unban",
    "kick",
    "mute",
    "unmute",
    "warn",
    "warns",
    "resetwarns",
    "pin",
    "del",
    "ai",
    "model",
  ]);
  if (!adminCommands.has(name)) {
    await tg.sendMessage(env, chatId, "الأمر مش معروف. اكتب /help.", replyParams(message));
    return;
  }
  if (!isGroup) {
    await tg.sendMessage(env, chatId, "الأوامر دي بتشتغل جوه الجروبات بس.", replyParams(message));
    return;
  }
  if (!(await requireAdmin(message, env))) {
    await tg.sendMessage(env, chatId, "الأمر ده للأدمن بس.", replyParams(message));
    return;
  }

  const settings = await getSettings(env, chatId);

  switch (name) {
    case "settings": {
      await tg.sendMessage(env, chatId, settingsText(settings), {
        parse_mode: "HTML",
        ...replyParams(message),
        reply_markup: {
          inline_keyboard: [
            [
              { text: `${settings.welcome.enabled ? "✅" : "❌"} ترحيب`, callback_data: "set:welcome" },
              { text: `${settings.antilink.enabled ? "✅" : "❌"} لينكات`, callback_data: "set:antilink" },
            ],
            [
              { text: `${settings.antispam.enabled ? "✅" : "❌"} سبام`, callback_data: "set:antispam" },
              { text: `${settings.ai.enabled ? "✅" : "❌"} ذكاء اصطناعي`, callback_data: "set:ai" },
            ],
          ],
        },
      });
      return;
    }
    case "welcome": {
      const on = args.toLowerCase() === "on" || args === "تشغيل";
      const off = args.toLowerCase() === "off" || args === "ايقاف" || args === "إيقاف";
      if (!on && !off) {
        await tg.sendMessage(
          env,
          chatId,
          `الترحيب: ${settings.welcome.enabled ? "مفتوح" : "مقفول"}\n\nالنص الحالي:\n${settings.welcome.text}\n\nالمتغيرات: ${WELCOME_PLACEHOLDERS}`,
          replyParams(message)
        );
        return;
      }
      await saveSettings(env, chatId, { welcome: { enabled: on } });
      await tg.sendMessage(env, chatId, on ? "الترحيب اتفتح." : "الترحيب اتقفل.", replyParams(message));
      return;
    }
    case "setwelcome": {
      if (!args) {
        await tg.sendMessage(env, chatId, `اكتب النص بعد الأمر. المتغيرات: ${WELCOME_PLACEHOLDERS}`, replyParams(message));
        return;
      }
      await saveSettings(env, chatId, { welcome: { text: args.slice(0, 800), enabled: true } });
      await tg.sendMessage(env, chatId, "رسالة الترحيب اتحدثت.", replyParams(message));
      return;
    }
    case "antilink": {
      const enabled = args.toLowerCase() !== "off" && args !== "ايقاف" && args !== "إيقاف";
      await saveSettings(env, chatId, { antilink: { enabled } });
      await tg.sendMessage(env, chatId, enabled ? "منع اللينكات اتفتح." : "منع اللينكات اتقفل.", replyParams(message));
      return;
    }
    case "allow": {
      if (!args) {
        const list = settings.antilink.allowDomains;
        await tg.sendMessage(env, chatId, list.length ? `المسموح: ${list.join(", ")}` : "مفيش دومينات مسموحة.", replyParams(message));
        return;
      }
      const domains = [...new Set([...settings.antilink.allowDomains, args.split(/\s+/)[0].toLowerCase()])];
      await saveSettings(env, chatId, { antilink: { allowDomains: domains } });
      await tg.sendMessage(env, chatId, `تم استثناء: ${domains.join(", ")}`, replyParams(message));
      return;
    }
    case "unallow": {
      const domains = settings.antilink.allowDomains.filter((d) => d !== args.toLowerCase());
      await saveSettings(env, chatId, { antilink: { allowDomains: domains } });
      await tg.sendMessage(env, chatId, domains.length ? `المسموح: ${domains.join(", ")}` : "مفيش دومينات مسموحة.", replyParams(message));
      return;
    }
    case "antispam": {
      const enabled = args.toLowerCase() !== "off" && args !== "ايقاف" && args !== "إيقاف";
      await saveSettings(env, chatId, { antispam: { enabled } });
      await tg.sendMessage(env, chatId, enabled ? "منع السبام اتفتح." : "منع السبام اتقفل.", replyParams(message));
      return;
    }
    case "setflood": {
      const [count, seconds] = args.split(/\s+/).map((n) => Number(n));
      if (!count || !seconds) {
        await tg.sendMessage(env, chatId, "الشكل: /setflood 6 10 (عدد الرسايل وعدد الثواني)", replyParams(message));
        return;
      }
      await saveSettings(env, chatId, { antispam: { floodMessages: count, floodSeconds: seconds } });
      await tg.sendMessage(env, chatId, `تم: ${count} رسالة في ${seconds} ثانية.`, replyParams(message));
      return;
    }
    case "addword": {
      if (!args) {
        await tg.sendMessage(env, chatId, "اكتب الكلمة بعد الأمر.", replyParams(message));
        return;
      }
      const words = [...new Set([...settings.antispam.bannedWords, args.toLowerCase()])];
      await saveSettings(env, chatId, { antispam: { bannedWords: words } });
      await tg.sendMessage(env, chatId, `اتضافت: ${args}.`, replyParams(message));
      return;
    }
    case "delword": {
      const words = settings.antispam.bannedWords.filter((w) => w !== args.toLowerCase());
      await saveSettings(env, chatId, { antispam: { bannedWords: words } });
      await tg.sendMessage(env, chatId, `اتشالت: ${args}.`, replyParams(message));
      return;
    }
    case "words": {
      const words = settings.antispam.bannedWords;
      await tg.sendMessage(env, chatId, words.length ? words.join(", ") : "مفيش كلمات ممنوعة.", replyParams(message));
      return;
    }
    case "setlimits": {
      const patch = {};
      for (const pair of args.split(/\s+/)) {
        const [key, value] = pair.split("=");
        const num = Number(value);
        if (!num || num <= 0) continue;
        if (key === "mute") patch.muteAfter = num;
        if (key === "ban") patch.banAfter = num;
        if (key === "minutes") patch.muteMinutes = num;
      }
      if (!Object.keys(patch).length) {
        await tg.sendMessage(
          env,
          chatId,
          `الحالي: كتم بعد ${settings.escalation.muteAfter}، حظر بعد ${settings.escalation.banAfter}، مدة الكتم ${settings.escalation.muteMinutes} دقيقة.\nالشكل: /setlimits mute=3 ban=5 minutes=60`,
          replyParams(message)
        );
        return;
      }
      const next = await saveSettings(env, chatId, { escalation: patch });
      await tg.sendMessage(
        env,
        chatId,
        `تم: كتم بعد ${next.escalation.muteAfter}، حظر بعد ${next.escalation.banAfter}، مدة الكتم ${next.escalation.muteMinutes} دقيقة.`,
        replyParams(message)
      );
      return;
    }
    case "ai": {
      const enabled = args.toLowerCase() !== "off" && args !== "ايقاف" && args !== "إيقاف";
      await saveSettings(env, chatId, { ai: { enabled } });
      await tg.sendMessage(env, chatId, enabled ? "الذكاء الاصطناعي اتفتح." : "الذكاء الاصطناعي اتقفل.", replyParams(message));
      return;
    }
    case "model": {
      const choice = args.toLowerCase();
      if (!["auto", "groq", "gemini"].includes(choice)) {
        await tg.sendMessage(
          env,
          chatId,
          `الموديل الحالي: ${settings.ai.provider || "auto"}\nاختار: /model auto أو /model groq أو /model gemini`,
          replyParams(message)
        );
        return;
      }
      await saveSettings(env, chatId, { ai: { provider: choice === "auto" ? null : choice } });
      await tg.sendMessage(env, chatId, `تم: ${choice}.`, replyParams(message));
      return;
    }
    case "warn": {
      const user = targetUser(message);
      if (!user) {
        await tg.sendMessage(env, chatId, "اعمل ريبلاي على رسالة العضو أو اكتب /warn ثم رقمه.", replyParams(message));
        return;
      }
      const strikes = await addStrike(env, chatId, user.id);
      const decision = escalationFor(strikes, settings.escalation);
      await tg
        .sendMessage(env, chatId, `${mention(user)} تحذير ${strikes}. ${decision.text}`, { parse_mode: "HTML" })
        .catch(() => {});
      return;
    }
    case "warns": {
      const user = targetUser(message);
      if (!user) {
        await tg.sendMessage(env, chatId, "اعمل ريبلاي على رسالة العضو.", replyParams(message));
        return;
      }
      const strikes = await getStrikes(env, chatId, user.id);
      await tg.sendMessage(env, chatId, `${displayName(user)}: ${strikes} مخالفة.`, replyParams(message));
      return;
    }
    case "resetwarns": {
      const user = targetUser(message);
      if (!user) {
        await tg.sendMessage(env, chatId, "اعمل ريبلاي على رسالة العضو.", replyParams(message));
        return;
      }
      await clearStrikes(env, chatId, user.id);
      await tg.sendMessage(env, chatId, `اتصفرت مخالفات ${displayName(user)}.`, replyParams(message));
      return;
    }
    case "mute": {
      const user = targetUser(message);
      if (!user) {
        await tg.sendMessage(env, chatId, "اعمل ريبلاي على رسالة العضو أو اكتب رقمه بعد الأمر.", replyParams(message));
        return;
      }
      const minutes = Number(args.split(/\s+/).find((a) => /^\d+$/.test(a))) || Number(settings.escalation.muteMinutes) || 60;
      const until = Math.floor(Date.now() / 1000) + minutes * 60;
      try {
        await tg.restrictChatMember(env, chatId, user.id, null, until);
        await tg.sendMessage(env, chatId, `اتكتم ${displayName(user)} لمدة ${minutes} دقيقة.`, replyParams(message));
      } catch {
        await warnRights(env, chatId);
      }
      return;
    }
    case "unmute": {
      const user = targetUser(message);
      if (!user) {
        await tg.sendMessage(env, chatId, "اعمل ريبلاي على رسالة العضو.", replyParams(message));
        return;
      }
      try {
        await tg.unrestrictChatMember(env, chatId, user.id);
        await tg.sendMessage(env, chatId, `اتفك الكتم عن ${displayName(user)}.`, replyParams(message));
      } catch {
        await warnRights(env, chatId);
      }
      return;
    }
    case "ban": {
      const user = targetUser(message);
      if (!user) {
        await tg.sendMessage(env, chatId, "اعمل ريبلاي على رسالة العضو أو اكتب رقمه بعد الأمر.", replyParams(message));
        return;
      }
      try {
        await tg.banChatMember(env, chatId, user.id);
        if (message.reply_to_message) await tg.deleteMessage(env, chatId, message.reply_to_message.message_id).catch(() => {});
        await tg.sendMessage(env, chatId, `اتحظر ${displayName(user)}.`, replyParams(message));
      } catch {
        await warnRights(env, chatId);
      }
      return;
    }
    case "unban": {
      const user = targetUser(message);
      if (!user) {
        await tg.sendMessage(env, chatId, "اكتب رقم العضو بعد الأمر.", replyParams(message));
        return;
      }
      try {
        await tg.unbanChatMember(env, chatId, user.id);
        await tg.sendMessage(env, chatId, `اتفك الحظر عن ${displayName(user)}.`, replyParams(message));
      } catch {
        await warnRights(env, chatId);
      }
      return;
    }
    case "kick": {
      const user = targetUser(message);
      if (!user) {
        await tg.sendMessage(env, chatId, "اعمل ريبلاي على رسالة العضو أو اكتب رقمه بعد الأمر.", replyParams(message));
        return;
      }
      try {
        await tg.banChatMember(env, chatId, user.id);
        await tg.unbanChatMember(env, chatId, user.id);
        await tg.sendMessage(env, chatId, `اتشال ${displayName(user)} من الجروب.`, replyParams(message));
      } catch {
        await warnRights(env, chatId);
      }
      return;
    }
    case "pin": {
      const target = message.reply_to_message;
      if (!target) {
        await tg.sendMessage(env, chatId, "اعمل ريبلاي على الرسالة اللي عايز تثبتها.", replyParams(message));
        return;
      }
      try {
        await tg.pinChatMessage(env, chatId, target.message_id, true);
        await tg.sendMessage(env, chatId, "اتثبتت.", replyParams(message));
      } catch {
        await warnRights(env, chatId);
      }
      return;
    }
    case "del": {
      const target = message.reply_to_message;
      if (!target) {
        await tg.sendMessage(env, chatId, "اعمل ريبلاي على الرسالة اللي عايز تمسحها.", replyParams(message));
        return;
      }
      try {
        await tg.deleteMessage(env, chatId, target.message_id);
        await tg.deleteMessage(env, chatId, message.message_id).catch(() => {});
      } catch {
        await warnRights(env, chatId);
      }
      return;
    }
    default:
      return;
  }
}

function settingsText(settings) {
  return [
    "<b>إعدادات الجروب</b>",
    `ترحيب: ${settings.welcome.enabled ? "مفتوح" : "مقفول"}`,
    `منع لينكات: ${settings.antilink.enabled ? "مفتوح" : "مقفول"}${settings.antilink.allowDomains.length ? ` (مسموح: ${settings.antilink.allowDomains.join(", ")})` : ""}`,
    `منع سبام: ${settings.antispam.enabled ? "مفتوح" : "مقفول"} (${settings.antispam.floodMessages} رسالة / ${settings.antispam.floodSeconds} ثانية)`,
    `كلمات ممنوعة: ${settings.antispam.bannedWords.length}`,
    `التصعيد: تحذير ← كتم بعد ${settings.escalation.muteAfter} ← حظر بعد ${settings.escalation.banAfter} (كتم ${settings.escalation.muteMinutes} دقيقة)`,
    `الذكاء الاصطناعي: ${settings.ai.enabled ? "مفتوح" : "مقفول"} (${settings.ai.provider || "auto"})`,
  ].join("\n");
}

async function handleCallback(query, env) {
  const data = (query && query.data) || "";
  const chatId = query && query.message ? query.message.chat.id : null;
  const messageId = query && query.message ? query.message.message_id : null;
  const userId = query && query.from ? query.from.id : null;

  if (!data.startsWith("set:") || !chatId) {
    await tg.answerCallbackQuery(env, query.id);
    return;
  }

  const member = await getMember(env, chatId, userId, tg.getChatMember);
  if (!isAdminMember(member)) {
    await tg.answerCallbackQuery(env, query.id, "الأزرار دي للأدمن بس.");
    return;
  }

  const section = data.slice(4);
  const settings = await getSettings(env, chatId);
  const current = settings[section] && settings[section].enabled;
  await saveSettings(env, chatId, { [section]: { enabled: !current } });
  const next = await getSettings(env, chatId);

  await tg.answerCallbackQuery(env, query.id, next[section].enabled ? "اتفتح" : "اتقفل");
  if (messageId) {
    await tg
      .editMessageText(env, chatId, messageId, settingsText(next), {
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [
            [
              { text: `${next.welcome.enabled ? "✅" : "❌"} ترحيب`, callback_data: "set:welcome" },
              { text: `${next.antilink.enabled ? "✅" : "❌"} لينكات`, callback_data: "set:antilink" },
            ],
            [
              { text: `${next.antispam.enabled ? "✅" : "❌"} سبام`, callback_data: "set:antispam" },
              { text: `${next.ai.enabled ? "✅" : "❌"} ذكاء اصطناعي`, callback_data: "set:ai" },
            ],
          ],
        },
      })
      .catch(() => {});
  }
                             }
