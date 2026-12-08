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
import { ask, makeQuiz, summarize, translate } from "./ai.js";

const HELP_TEXT = [
  "Member commands:",
  "/ask your question - ask the AI",
  "/summary - summary of the last 100 messages (admins)",
  "/id - this group's id and yours",
  "/help - this message",
  "",
  "Admin commands:",
  "/ban /kick /mute /unmute /warn /warns /resetwarns",
  "/pin /del - reply to the message",
  "/settings - group settings",
  "/welcome on|off - welcome message",
  "/setwelcome text - edit the welcome message",
  "/antilink on|off - block links",
  "/allow example.com - allow a domain",
  "/antispam on|off - block spam",
  "/setflood 6 10 - messages per seconds",
  "/addword word - add a banned word",
  "/words - banned words",
  "/setlimits mute=3 ban=5 minutes=60",
  "/clear 50 - delete recent messages (asks first)",
  "/lock /unlock - freeze or unfreeze the group",
  "/slowmode 10 - one message per member every N seconds",
  "/logs set -1001234567890 | /logs off",
  "/poll Question | option | option",
  "",
  "",
  "Economy: /daily /work /balance /pay 20 (as a reply) /top /shop /buy role",
  "Economy (admins): /give 50 (as a reply) /resetbal (reply or whole group, asks first) /shop add vip 500",
  "Games: /ttt (reply to a member) /rps /trivia",
  "Fun: /truth /dare /meme /joke /ship name | name",
  "Tools: /weather Cairo /crypto btc /shorten link /userinfo /serverinfo",
  "",
  "Member commands: /rank /rep /suggest /ticket /remind 1h text /points /quiz",
].join("\n");

const WELCOME_PLACEHOLDERS = "{name}, {chat}, {id}, {count}";

const START_TEXT = [
  "<b>Group Manager</b>",
  "",
  "I keep this group tidy and answer questions with open-source AI.",
  "",
  "- Welcome messages for new members",
  "- Anti-spam and anti-link: warn, then mute, then ban",
  "- Admin tools: /ban /mute /warn /kick /pin /del",
  "- Captcha on join, anti-flood, rules and reports",
  "- Quizzes with points and a leaderboard",
  "- AI: /ask, /translate, /summary, and replies when I am mentioned",
  "",
  "Tap a button to see more.",
].join("\n");

const MENU_KEYBOARD = [
  [
    { text: "Settings", callback_data: "menu:settings" },
    { text: "Moderation", callback_data: "menu:moderation" },
  ],
  [
    { text: "AI", callback_data: "menu:ai" },
    { text: "Rules", callback_data: "menu:rules" },
  ],
  [
    { text: "Games", callback_data: "menu:games" },
    { text: "Stats", callback_data: "menu:stats" },
    { text: "Help", callback_data: "menu:help" },
  ],
  [{ text: "Close", callback_data: "menu:close" }],
];

function menuText(view, settings) {
  if (view === "settings") return settingsText(settings);
  if (view === "moderation") {
    return [
      "<b>Moderation</b>",
      "",
      "/antilink on|off - block links",
      "/allow example.com - allow a domain",
      "/unallow example.com - remove a domain",
      "/antispam on|off - block spam",
      "/setflood 6 10 - messages per seconds",
      "/addword word - add a banned word",
      "/delword word - remove a banned word",
      "/words - list banned words",
      "/setlimits mute=3 ban=5 minutes=60",
      "",
      "/warn /warns /resetwarns /mute /unmute /ban /unban /kick /pin /del",
    ].join("\n");
  }
  if (view === "ai") {
    return [
      "<b>AI</b>",
      "",
      `Replies: ${settings.ai.enabled ? "on" : "off"}`,
      `Model: ${settings.ai.provider || "auto"}`,
      "",
      "/ask your question",
      "/summary - last 100 messages (admins)",
      "/model auto|groq|gemini",
      "/ai on|off",
      "",
      "Chain: Groq, then Gemini, then keyless fallback.",
    ].join("\n");
  }
  if (view === "rules") {
    const rulesText = settings.rules && settings.rules.text;
    return rulesText ? `<b>Group rules</b>\n${escapeHtml(rulesText)}` : "No rules set yet. Admins: use setrules followed by the rules.";
  }
  if (view === "stats") return "Stats are posted in the group. Send stats in the group to see them.";
  if (view === "games") {
    return [
      "<b>Games</b>",
      "",
      "quiz - post a question from the admin bank",
      "quiz ai - an AI-generated general-knowledge question (marked as AI)",
      "quiz add question | correct | wrong | wrong - add to the bank",
      "quiz daily 09:00 - one quiz a day (UTC), quiz daily off",
      "points or leaderboard - top 10 and your rank",
      "game - a word round with streaks (admins), game stop",
      "challenge set Title | days - weekly challenge (admins), challenge end",
      "points reset weekly on|off - Monday reset (admins)",
      "",
      "Religious questions are never generated: they come only from the admin bank, word for word.",
    ].join("\n");
  }
  return START_TEXT;
}

function menuKeyboard(view, settings) {
  if (view === "settings") {
    return [
      [
        { text: `${settings.welcome.enabled ? "✅" : "❌"} Welcome`, callback_data: "set:welcome" },
        { text: `${settings.antilink.enabled ? "✅" : "❌"} Anti-link`, callback_data: "set:antilink" },
      ],
      [
        { text: `${settings.antispam.enabled ? "✅" : "❌"} Anti-spam`, callback_data: "set:antispam" },
        { text: `${settings.ai.enabled ? "✅" : "❌"} AI`, callback_data: "set:ai" },
      ],
      [{ text: "Back", callback_data: "menu:home" }],
    ];
  }
  if (view === "moderation") {
    return [
      [
        { text: `${settings.antilink.enabled ? "✅" : "❌"} Anti-link`, callback_data: "set:antilink" },
        { text: `${settings.antispam.enabled ? "✅" : "❌"} Anti-spam`, callback_data: "set:antispam" },
      ],
      [{ text: "Back", callback_data: "menu:home" }],
    ];
  }
  if (view === "ai") {
    return [
      [{ text: `${settings.ai.enabled ? "✅" : "❌"} AI replies`, callback_data: "set:ai" }],
      [{ text: "Back", callback_data: "menu:home" }],
    ];
  }
  return MENU_KEYBOARD;
}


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

  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        await runCaptchaSweep(env).catch(() => {});
        await runSchedules(env).catch(() => {});
        await runDailyQuizzes(env).catch(() => {});
        await runChallenges(env).catch(() => {});
        await runWeeklyReset(env).catch(() => {});
        await runReminders(env).catch(() => {});
      })()
    );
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
      "I can't do that: I need to be an admin with delete, ban and mute rights."
    )
    .catch(() => {});
}

async function handleMessage(message, env) {
  const chat = message.chat;
  const chatId = chat.id;
  const isGroup = chat.type === "group" || chat.type === "supergroup";
  const from = message.from || {};

  if (Array.isArray(message.new_chat_members) && message.new_chat_members.length) {
    for (const member of message.new_chat_members) {
      if (member.is_bot) continue;
      await logEvent(env, chatId, `Join: ${escapeHtml(displayName(member))}`).catch(() => {});
    }
    return onJoin(message, env);
  }

  if (Array.isArray(message.left_chat_member) && message.left_chat_member) {
    await logEvent(env, chatId, `Leave: ${escapeHtml(displayName(message.left_chat_member))}`).catch(() => {});
    return;
  }

  const text = typeof message.text === "string" ? message.text : typeof message.caption === "string" ? message.caption : "";

  if (text.startsWith("/") || parseCommand(text)) {
    return onCommand(message, env, text);
  }

  if (isGroup) {
    const violated = await moderate(message, env);
    if (violated) return;
  }

  if (isGroup && text && !text.startsWith("/")) {
    const solved = await checkGuess(env, chatId, message, text).catch(() => false);
    if (solved) return;
  }

  if (isGroup && text && !text.startsWith("/")) {
    const triviaWin = await checkTrivia(env, chatId, message, text).catch(() => false);
    if (triviaWin) return;
  }

  if (isGroup && text) {
    const groupSettings = await getSettings(env, chatId);
    const slow = Number((groupSettings.slowmode && groupSettings.slowmode.seconds) || 0);
    if (slow > 0 && message.from && !message.from.is_bot) {
      const member = await getMember(env, chatId, message.from.id, tg.getChatMember);
      if (!isAdminMember(member)) {
        const key = `${chatId}:${message.from.id}`;
        const last = lastMessageAt.get(key) || 0;
        const now = Date.now();
        if (now - last < slow * 1000) {
          await tg.deleteMessage(env, chatId, message.message_id).catch(() => {});
          const warned = await markOnce(env, `sm:${key}`, slow);
          if (warned) {
            await tg.sendMessage(env, chatId, `${escapeHtml(displayName(message.from))}, slow mode is on: one message every ${slow} seconds.`, { parse_mode: "HTML" }).catch(() => {});
          }
          return;
        }
        lastMessageAt.set(key, now);
      }
    }
    await awardXp(env, chatId, message.from || {}, groupSettings).catch(() => {});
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
    await bumpJoin(env, chat.id);
    if (settings.captcha && settings.captcha.enabled) {
      const timeout = Number(settings.captcha.timeoutSeconds || 120);
      try {
        await tg.restrictChatMember(env, chat.id, member.id, undefined);
        await env.STATE.put(
          `cap:${chat.id}:${member.id}`,
          JSON.stringify({ chatId: chat.id, userId: member.id, deadline: Date.now() + timeout * 1000 }),
          { expirationTtl: 900 }
        );
      } catch {
        /* captcha needs restrict rights; skip quietly when missing */
      }
    }
    const rendered = String(settings.welcome.text)
      .replaceAll("{name}", displayName(member))
      .replaceAll("{chat}", chat.title || "this group")
      .replaceAll("{id}", String(member.id))
      .replaceAll("{count}", count);

    await tg
      .sendMessage(env, chat.id, settings.captcha && settings.captcha.enabled ? `${rendered}\n\nTap the button within 2 minutes or you will be removed.` : rendered, {
        parse_mode: "HTML",
        reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
        ...(settings.captcha && settings.captcha.enabled
          ? { reply_markup: { inline_keyboard: [[{ text: "I am human", callback_data: `cap:${member.id}` }]] } }
          : {}),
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
    if (blocked.length) reason = `Links are not allowed here (${escapeHtml(blocked[0].slice(0, 60))})`;
  }

  if (!reason && settings.antispam.enabled) {
    const banned = findBannedWord(text, settings.antispam.bannedWords);
    if (banned) reason = `Banned word: ${escapeHtml(banned)}`;
    if (!reason && settings.antispam.blockForwards && message.forward_origin) {
      reason = "Forwarding from channels is not allowed";
    }
    if (!reason) {
      const hits = noteMessageForFlood(chatId, from.id, settings.antispam.floodSeconds);
      if (hits > Number(settings.antispam.floodMessages)) {
        reason = `Too many messages too fast (${hits} in ${settings.antispam.floodSeconds}s)`;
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
        .sendMessage(env, chatId, `The AI models are unavailable right now. Try again in a minute.${diag}`)
        .catch(() => {});
      return null;
    }
    console.error("ai call failed", err && err.stack ? err.stack : err);
    await tg.sendMessage(env, chatId, "Something went wrong while preparing the reply. Please try again.").catch(() => {});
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

  const question = (handle ? text.replace(new RegExp(handle, "gi"), "") : text).trim() || "Say hi and tell me what you need.";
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

const MODERATION_WORDS = new Set([
  "ban", "unban", "kick", "mute", "unmute", "warn", "warns", "resetwarns", "pin", "del",
]);
const NAKED_WORDS = new Set([
  "start", "help", "id", "settings", "welcome", "antilink", "antispam", "words", "stats",
  "rules", "report", "ai", "leaderboard", "lock", "unlock", "ticket", "rank", "rep",
  "daily", "balance", "wallet", "top", "ttt", "rps", "trivia", "truth", "dare", "meme",
  "joke", "userinfo", "whois", "serverinfo", "groupinfo", "resetbal", "work",
]);
const OPTIONAL_WORDS = new Set(["ship", "pay", "weather", "crypto", "shorten", "short", "give", "shop", "buy"]);
const FREETEXT_WORDS = new Set([
  "clear", "slowmode", "logs", "poll", "suggest", "remind",
  "ask", "translate", "setwelcome", "setrules", "allow", "unallow", "addword", "delword",
  "setflood", "setlimits", "model", "summary", "schedule",
]);

function parseCommand(text) {
  const slash = text.match(/^\/([A-Za-z0-9_]+)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/);
  if (slash) return { name: slash[1].toLowerCase(), target: slash[2] || null, args: (slash[3] || "").trim() };

  const bare = text.match(/^([A-Za-z]{2,})(?:\s+([\s\S]*))?$/);
  if (!bare) return null;
  const word = bare[1].toLowerCase();
  const args = (bare[2] || "").trim();
  if (MODERATION_WORDS.has(word)) {
    if (!args) return { name: word, target: null, args: "" };
    const first = args.split(/\s+/)[0];
    const ok = /^@[A-Za-z0-9_]{3,}$/.test(first) || /^\d{4,}$/.test(first);
    return ok ? { name: word, target: null, args } : null;
  }
  if (NAKED_WORDS.has(word)) {
    return args ? null : { name: word, target: null, args: "" };
  }
  if (word === "quiz" || word === "challenge" || word === "game" || word === "points") {
    return { name: word, target: null, args };
  }
  if (OPTIONAL_WORDS.has(word)) {
    return { name: word, target: null, args };
  }
  if (FREETEXT_WORDS.has(word)) {
    return args ? { name: word, target: null, args } : null;
  }
  return null;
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

// --- small KV helper for the extra features ----------------------------------
const memKv = new Map();

async function storeGet(env, key) {
  try {
    if (env && env.STATE && typeof env.STATE.get === "function") {
      const raw = await env.STATE.get(key);
      return raw ? JSON.parse(raw) : null;
    }
  } catch {
    return null;
  }
  return memKv.has(key) ? memKv.get(key) : null;
}

async function storePut(env, key, value, ttl) {
  if (env && env.STATE && typeof env.STATE.put === "function") {
    await env.STATE.put(key, JSON.stringify(value), ttl ? { expirationTtl: ttl } : {});
    return;
  }
  memKv.set(key, value);
}

async function storeDel(env, key) {
  if (env && env.STATE && typeof env.STATE.delete === "function") {
    await env.STATE.delete(key);
    return;
  }
  memKv.delete(key);
}

// --- economy -----------------------------------------------------------------
const DAILY_COINS = 50;
const DAILY_MS = 24 * 60 * 60 * 1000;

async function ecoGet(env, chatId) {
  const data = await storeGet(env, `eco:${chatId}`);
  return data && data.users ? data : { users: {} };
}

async function ecoAdd(env, chatId, user, amount) {
  const eco = await ecoGet(env, chatId);
  const id = String(user.id);
  const rec = eco.users[id] || { name: displayName(user), coins: 0, lastDaily: 0 };
  rec.name = displayName(user);
  rec.coins = Math.max(0, Math.round(Number(rec.coins || 0) + Number(amount || 0)));
  eco.users[id] = rec;
  const ids = Object.keys(eco.users);
  if (ids.length > 400) {
    ids
      .sort((a, b) => Number(eco.users[a].coins || 0) - Number(eco.users[b].coins || 0))
      .slice(0, ids.length - 400)
      .forEach((key) => delete eco.users[key]);
  }
  await storePut(env, `eco:${chatId}`, eco);
  return rec;
}

async function dailyCommand(message, env, chatId) {
  const eco = await ecoGet(env, chatId);
  const id = String(message.from.id);
  const rec = eco.users[id] || { name: displayName(message.from), coins: 0, lastDaily: 0 };
  const wait = DAILY_MS - (Date.now() - Number(rec.lastDaily || 0));
  if (wait > 0) {
    const hours = Math.max(1, Math.ceil(wait / 3600000));
    await tg.sendMessage(env, chatId, `You already claimed today. Come back in about ${hours}h.`, replyParams(message));
    return;
  }
  rec.lastDaily = Date.now();
  rec.name = displayName(message.from);
  rec.coins = Number(rec.coins || 0) + DAILY_COINS;
  eco.users[id] = rec;
  await storePut(env, `eco:${chatId}`, eco);
  await tg.sendMessage(env, chatId, `+${DAILY_COINS} coins. Balance: ${rec.coins}.`, replyParams(message));
}

async function balanceCommand(message, env, chatId) {
  const eco = await ecoGet(env, chatId);
  const rec = eco.users[String(message.from.id)] || { coins: 0 };
  await tg.sendMessage(env, chatId, `You have ${Number(rec.coins || 0)} coins.`, replyParams(message));
}

async function payCommand(message, env, chatId, args) {
  const target = message.reply_to_message && message.reply_to_message.from;
  const amount = Math.floor(Number(String(args).split(/\s+/)[0]));
  if (!target || target.is_bot) {
    await tg.sendMessage(env, chatId, "Reply to the member you want to pay: pay 20 (as a reply).", replyParams(message));
    return;
  }
  if (!Number.isFinite(amount) || amount <= 0) {
    await tg.sendMessage(env, chatId, "Give a positive whole number of coins, e.g. pay 20.", replyParams(message));
    return;
  }
  if (String(target.id) === String(message.from.id)) {
    await tg.sendMessage(env, chatId, "You cannot pay yourself.", replyParams(message));
    return;
  }
  const eco = await ecoGet(env, chatId);
  const sender = eco.users[String(message.from.id)] || { coins: 0 };
  if (Number(sender.coins || 0) < amount) {
    await tg.sendMessage(env, chatId, `You only have ${Number(sender.coins || 0)} coins.`, replyParams(message));
    return;
  }
  await ecoAdd(env, chatId, message.from, -amount);
  const after = await ecoAdd(env, chatId, target, amount);
  await tg.sendMessage(env, chatId, `${displayName(message.from)} paid ${amount} coins to ${displayName(target)}. Their balance: ${after.coins}.`, replyParams(message));
}

async function topCommand(message, env, chatId) {
  const eco = await ecoGet(env, chatId);
  const rows = Object.entries(eco.users)
    .map(([id, rec]) => ({ id, name: rec.name || id, coins: Number(rec.coins || 0) }))
    .sort((a, b) => b.coins - a.coins)
    .slice(0, 10);
  if (!rows.length) {
    await tg.sendMessage(env, chatId, "Nobody has coins yet. Try daily.", replyParams(message));
    return;
  }
  const body = rows.map((r, i) => `${i + 1}. ${escapeHtml(r.name)}: ${r.coins}`).join("\n");
  await tg.sendMessage(env, chatId, `<b>Richest members</b>\n${body}`, { parse_mode: "HTML", ...replyParams(message) });
}

// --- tic tac toe -------------------------------------------------------------
const TTT_LINES = [
  [0, 1, 2], [3, 4, 5], [6, 7, 8],
  [0, 3, 6], [1, 4, 7], [2, 5, 8],
  [0, 4, 8], [2, 4, 6],
];

function tttKeyboard(board) {
  const rows = [];
  for (let r = 0; r < 3; r += 1) {
    const row = [];
    for (let c = 0; c < 3; c += 1) {
      const i = r * 3 + c;
      const mark = board[i] || " ";
      row.push({ text: mark === " " ? "\u00b7" : mark, callback_data: `ttt:${i}` });
    }
    rows.push(row);
  }
  return { inline_keyboard: rows };
}

function tttWinner(board) {
  for (const [a, b, c] of TTT_LINES) {
    if (board[a] !== " " && board[a] === board[b] && board[b] === board[c]) return board[a];
  }
  return board.every((cell) => cell !== " ") ? "draw" : "";
}

function tttBotMove(board) {
  const free = board.map((cell, i) => (cell === " " ? i : -1)).filter((i) => i >= 0);
  if (!free.length) return -1;
  return free[Math.floor(Math.random() * free.length)];
}

async function tttCommand(message, env, chatId) {
  const existing = await storeGet(env, `ttg:${chatId}`);
  if (existing && existing.board && !tttWinner(existing.board)) {
    await tg.sendMessage(env, chatId, "A game is already running in this group. Finish it or wait 15 minutes.", replyParams(message));
    return;
  }
  const opponent = message.reply_to_message && message.reply_to_message.from;
  const vsMember = Boolean(opponent && !opponent.is_bot && String(opponent.id) !== String(message.from.id));
  const game = {
    board: [" ", " ", " ", " ", " ", " ", " ", " ", " "],
    x: message.from.id,
    xName: displayName(message.from),
    o: vsMember ? opponent.id : 0,
    oName: vsMember ? displayName(opponent) : "Bot",
    bot: !vsMember,
    turn: "X",
    msg: 0,
  };
  const sent = await tg.sendMessage(
    env,
    chatId,
    `<b>Tic tac toe</b>\nX: ${escapeHtml(game.xName)}\nO: ${escapeHtml(game.oName)}\n${escapeHtml(game.xName)} starts.`,
    { parse_mode: "HTML", reply_markup: tttKeyboard(game.board), ...replyParams(message) }
  );
  game.msg = sent && sent.message_id ? sent.message_id : 0;
  await storePut(env, `ttg:${chatId}`, game, 900);
}

// --- rock paper scissors -----------------------------------------------------
const RPS_MOVES = ["rock", "paper", "scissors"];
const RPS_BEATS = { rock: "scissors", paper: "rock", scissors: "paper" };
const RPS_EMOJI = { rock: "\u270a", paper: "\u270b", scissors: "\u270c\ufe0f" };

function rpsKeyboard() {
  return {
    inline_keyboard: [
      RPS_MOVES.map((m) => ({ text: `${RPS_EMOJI[m]} ${m}`, callback_data: `rps:${m}` })),
    ],
  };
}

// --- trivia ------------------------------------------------------------------
const TRIVIA = [
  { q: "Which planet is known as the Red Planet?", a: "mars" },
  { q: "How many sides does a hexagon have?", a: "6" },
  { q: "What is the capital of Japan?", a: "tokyo" },
  { q: "Which gas do plants take in from the air?", a: "carbon dioxide" },
  { q: "What does HTTP stand for? (three words)", a: "hypertext transfer protocol" },
  { q: "How many bits are in one byte?", a: "8" },
  { q: "Which ocean is the largest?", a: "pacific" },
  { q: "What is 12 x 12?", a: "144" },
  { q: "Which language runs in a web browser and shares its name with a coffee?", a: "javascript" },
  { q: "What is the chemical symbol for gold?", a: "au" },
];

function normaliseAnswer(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

async function triviaCommand(message, env, chatId) {
  const pick = TRIVIA[Math.floor(Math.random() * TRIVIA.length)];
  await storePut(env, `triv:${chatId}`, { a: pick.a, by: message.from.id, at: Date.now() }, 900);
  await tg.sendMessage(
    env,
    chatId,
    `<b>Trivia</b>\n${escapeHtml(pick.q)}\nFirst correct answer in the chat wins 20 coins.`,
    { parse_mode: "HTML", ...replyParams(message) }
  );
}

async function checkTrivia(env, chatId, message, text) {
  const state = await storeGet(env, `triv:${chatId}`);
  if (!state || !state.a) return false;
  if (Date.now() - Number(state.at || 0) > 15 * 60 * 1000) {
    await storeDel(env, `triv:${chatId}`);
    return false;
  }
  if (normaliseAnswer(text) !== normaliseAnswer(state.a)) return false;
  await storeDel(env, `triv:${chatId}`);
  const rec = await ecoAdd(env, chatId, message.from, 20);
  await tg.sendMessage(
    env,
    chatId,
    `${escapeHtml(displayName(message.from))} got it: ${escapeHtml(state.a)}. +20 coins (balance ${rec.coins}).`,
    { parse_mode: "HTML" }
  );
  return true;
}

// --- truth and dare, meme, joke, ship ---------------------------------------
const TRUTH_PROMPTS = [
  "What is the last thing you searched for on your phone?",
  "What is one app you would delete if you had to?",
  "What is the longest you have gone without sleep?",
  "What is a small thing that instantly annoys you?",
  "What is the last photo in your camera roll? Describe it.",
  "What is one skill you wish you had?",
  "What is the most useless fact you know?",
  "What is your most used emoji?",
];

const DARE_PROMPTS = [
  "Send the last photo in your gallery.",
  "Write your next three messages in emojis only.",
  "Send a voice note singing one line of any song.",
  "Change your group nickname for one hour.",
  "Send a compliment to the last person who messaged you.",
  "Type your name with your eyes closed.",
  "Send the fifth photo in your gallery.",
  "Describe the person above you in three words.",
];

const JOKES = [
  "Why do programmers prefer dark mode? Because light attracts bugs.",
  "I told my computer I needed a break, and it said: no problem, I will go to sleep.",
  "There are two hard things in computing: cache invalidation, naming things, and off by one errors.",
  "Why did the developer go broke? Because they used up all their cache.",
  "My code does not have bugs, it has randomly generated features.",
  "Why was the JavaScript developer sad? Because they did not know how to null their feelings.",
  "A SQL query walks into a bar, walks up to two tables and asks: may I join you?",
];

const MEMES = [
  "me: I will fix this one small thing\nthe codebase: *opens 40 files*",
  "nobody: \nmy brain at 3am: remember that thing you said in 2019",
  "working code: exists\nexplanation of why it works: does not exist",
  "deadline: tomorrow\nme: starts a new side project",
  "tests passing locally\ntests in production: hold my coffee",
  "sudo make me a sandwich\nerror: sandwich not found",
];

function pickFrom(list) {
  return list[Math.floor(Math.random() * list.length)];
}

async function truthDareCommand(message, env, chatId, kind) {
  const list = kind === "dare" ? DARE_PROMPTS : TRUTH_PROMPTS;
  const label = kind === "dare" ? "Dare" : "Truth";
  await tg.sendMessage(env, chatId, `<b>${label}</b>\n${escapeHtml(pickFrom(list))}`, {
    parse_mode: "HTML",
    reply_markup: {
      inline_keyboard: [
        [
          { text: "Another truth", callback_data: "td:truth" },
          { text: "Another dare", callback_data: "td:dare" },
        ],
      ],
    },
    ...replyParams(message),
  });
}

async function memeCommand(message, env, chatId) {
  await tg.sendMessage(env, chatId, escapeHtml(pickFrom(MEMES)), {
    reply_markup: { inline_keyboard: [[{ text: "Another one", callback_data: "jk:meme" }]] },
    ...replyParams(message),
  });
}

async function jokeCommand(message, env, chatId) {
  await tg.sendMessage(env, chatId, escapeHtml(pickFrom(JOKES)), {
    reply_markup: { inline_keyboard: [[{ text: "Another joke", callback_data: "jk:joke" }]] },
    ...replyParams(message),
  });
}

function shipScore(a, b) {
  const key = [String(a).toLowerCase(), String(b).toLowerCase()].sort().join("+");
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) hash = (hash * 31 + key.charCodeAt(i)) % 100000;
  return hash % 101;
}

async function shipCommand(message, env, chatId, args) {
  let first = "";
  let second = "";
  const reply = message.reply_to_message && message.reply_to_message.from;
  if (reply) {
    first = displayName(message.from);
    second = displayName(reply);
  } else if (args && args.includes("|")) {
    const parts = args.split("|").map((p) => p.trim()).filter(Boolean);
    if (parts.length < 2) {
      await tg.sendMessage(env, chatId, "Use: ship name | name (or reply to a member with ship).", replyParams(message));
      return;
    }
    [first, second] = parts;
  } else {
    await tg.sendMessage(env, chatId, "Use: ship name | name (or reply to a member with ship).", replyParams(message));
    return;
  }
  const score = shipScore(first, second);
  const note =
    score > 85 ? "Made for each other." :
    score > 60 ? "Good match." :
    score > 35 ? "There is something there." :
    score > 15 ? "Rough start, but who knows." :
    "Run.";
  await tg.sendMessage(env, chatId, `${first} + ${second} = ${score}%\n${note}`, replyParams(message));
}

// --- batch 3: weather, crypto, shorten, userinfo, serverinfo -----------------
const COIN_IDS = {
  btc: "bitcoin",
  eth: "ethereum",
  sol: "solana",
  doge: "dogecoin",
  xrp: "ripple",
  ada: "cardano",
  bnb: "binancecoin",
  ton: "the-open-network",
  trx: "tron",
  ltc: "litecoin",
};

async function weatherCommand(message, env, chatId, city) {
  if (!city) {
    await tg.sendMessage(env, chatId, "Which city? e.g. weather Cairo", replyParams(message));
    return;
  }
  try {
    const geoRes = await fetch(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1&language=en&format=json`);
    const geo = await geoRes.json();
    const place = geo && Array.isArray(geo.results) ? geo.results[0] : null;
    if (!place) {
      await tg.sendMessage(env, chatId, `I could not find a place called ${city}.`, replyParams(message));
      return;
    }
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}&current=temperature_2m,relative_humidity_2m,wind_speed_10m,weather_code&timezone=auto`;
    const res = await fetch(url);
    const data = await res.json();
    const cur = data && data.current ? data.current : null;
    if (!cur) {
      await tg.sendMessage(env, chatId, "The weather service did not answer. Try again in a minute.", replyParams(message));
      return;
    }
    const where = [place.name, place.country].filter(Boolean).join(", ");
    await tg.sendMessage(
      env,
      chatId,
      `Weather in ${where}: ${cur.temperature_2m}\u00b0C, humidity ${cur.relative_humidity_2m}%, wind ${cur.wind_speed_10m} km/h.`,
      replyParams(message)
    );
  } catch {
    await tg.sendMessage(env, chatId, "The weather service did not answer. Try again in a minute.", replyParams(message));
  }
}

async function cryptoCommand(message, env, chatId, symbol) {
  const raw = String(symbol || "").trim().toLowerCase();
  if (!raw) {
    await tg.sendMessage(env, chatId, "Which coin? e.g. crypto btc", replyParams(message));
    return;
  }
  const id = COIN_IDS[raw] || raw;
  try {
    const res = await fetch(`https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(id)}&vs_currencies=usd&include_24hr_change=true`);
    const data = await res.json();
    const row = data && data[id];
    if (!row || typeof row.usd !== "number") {
      await tg.sendMessage(env, chatId, `I could not find a price for ${raw}. Try btc, eth, sol, doge, xrp, ada, bnb, ton, trx or ltc.`, replyParams(message));
      return;
    }
    const change = typeof row.usd_24h_change === "number" ? row.usd_24h_change.toFixed(2) : "?";
    await tg.sendMessage(env, chatId, `${raw.toUpperCase()}: $${row.usd} (24h ${change}%)`, replyParams(message));
  } catch {
    await tg.sendMessage(env, chatId, "The price service did not answer. Try again in a minute.", replyParams(message));
  }
}

async function shortenCommand(message, env, chatId, args) {
  const url = String(args || "").trim();
  if (!/^https?:\/\/\S+$/i.test(url)) {
    await tg.sendMessage(env, chatId, "Send a full link starting with http:// or https://", replyParams(message));
    return;
  }
  try {
    const res = await fetch(`https://is.gd/create.php?format=simple&url=${encodeURIComponent(url)}`);
    const text = (await res.text()).trim();
    if (!/^https?:\/\//i.test(text)) {
      await tg.sendMessage(env, chatId, "The shortener refused that link.", replyParams(message));
      return;
    }
    await tg.sendMessage(env, chatId, text, replyParams(message));
  } catch {
    await tg.sendMessage(env, chatId, "The shortener did not answer. Try again in a minute.", replyParams(message));
  }
}

async function userInfoCommand(message, env, chatId) {
  const target = (message.reply_to_message && message.reply_to_message.from) || message.from;
  let status = "member";
  try {
    const member = await getMember(env, chatId, target.id, tg.getChatMember);
    if (member && member.status) status = member.status;
  } catch {
    status = "unknown";
  }
  const eco = await ecoGet(env, chatId);
  const rec = eco.users[String(target.id)] || { coins: 0 };
  const lines = [
    `<b>User info</b>`,
    `Name: ${escapeHtml(displayName(target))}`,
    `Id: ${target.id}`,
    target.username ? `Username: @${escapeHtml(target.username)}` : "Username: none",
    `Status here: ${escapeHtml(status)}`,
    `Coins: ${Number(rec.coins || 0)}`,
  ];
  await tg.sendMessage(env, chatId, lines.join("\n"), { parse_mode: "HTML", ...replyParams(message) });
}

async function serverInfoCommand(message, env, chatId) {
  const settings = await getSettings(env, chatId);
  let members = "?";
  let admins = "?";
  try {
    members = String(await tg.getChatMemberCount(env, chatId));
  } catch {
    members = "?";
  }
  try {
    const list = await tg.getChatAdministrators(env, chatId);
    admins = String(Array.isArray(list) ? list.length : "?");
  } catch {
    admins = "?";
  }
  const onOff = (flag) => (flag ? "on" : "off");
  const lines = [
    `<b>Group info</b>`,
    `Title: ${escapeHtml(message.chat.title || "private chat")}`,
    `Id: ${chatId}`,
    `Members: ${members}`,
    `Admins: ${admins}`,
    `Welcome: ${onOff(settings.welcome && settings.welcome.enabled)}`,
    `Anti-link: ${onOff(settings.antilink && settings.antilink.enabled)}`,
    `Anti-spam: ${onOff(settings.antispam && settings.antispam.enabled)}`,
    `Slow mode: ${Number((settings.slowmode && settings.slowmode.seconds) || 0)}s`,
    `AI: ${onOff(settings.ai && settings.ai.enabled)}`,
    `Captcha: ${onOff(settings.captcha && settings.captcha.enabled)}`,
  ];
  await tg.sendMessage(env, chatId, lines.join("\n"), { parse_mode: "HTML", ...replyParams(message) });
}
// --- admin control of the economy, work and shop -----------------------------
async function ecoReset(env, chatId, targetId) {
  const eco = await ecoGet(env, chatId);
  if (targetId) {
    delete eco.users[String(targetId)];
  } else {
    eco.users = {};
  }
  await storePut(env, `eco:${chatId}`, eco);
}

async function giveCommand(message, env, chatId, args) {
  if (!(await requireAdmin(message, env))) {
    await tg.sendMessage(env, chatId, "This command is for admins only.", replyParams(message));
    return;
  }
  const target = message.reply_to_message && message.reply_to_message.from;
  const amount = Math.floor(Number(String(args || "").split(/\s+/)[0]));
  if (!target) {
    await tg.sendMessage(env, chatId, "Reply to the member and send: give 50", replyParams(message));
    return;
  }
  if (!Number.isFinite(amount) || amount <= 0) {
    await tg.sendMessage(env, chatId, "Give a positive whole number of coins, e.g. give 50.", replyParams(message));
    return;
  }
  const rec = await ecoAdd(env, chatId, target, amount);
  await tg.sendMessage(env, chatId, `${displayName(target)} now has ${rec.coins} coins (+${amount}).`, replyParams(message));
}

async function resetBalCommand(message, env, chatId) {
  if (!(await requireAdmin(message, env))) {
    await tg.sendMessage(env, chatId, "This command is for admins only.", replyParams(message));
    return;
  }
  const target = message.reply_to_message && message.reply_to_message.from;
  const label = target ? displayName(target) : "everyone in this group";
  const payload = target ? String(target.id) : "all";
  await tg.sendMessage(env, chatId, `Reset the coin balance of ${escapeHtml(label)}?`, {
    parse_mode: "HTML",
    reply_markup: {
      inline_keyboard: [
        [
          { text: "Reset", callback_data: `rb:yes:${payload}:${message.from.id}` },
          { text: "Cancel", callback_data: "rb:no" },
        ],
      ],
    },
    ...replyParams(message),
  });
}

async function workCommand(message, env, chatId) {
  const eco = await ecoGet(env, chatId);
  const id = String(message.from.id);
  const rec = eco.users[id] || { name: displayName(message.from), coins: 0, lastDaily: 0 };
  const wait = 60 * 60 * 1000 - (Date.now() - Number(rec.lastWork || 0));
  if (wait > 0) {
    const minutes = Math.max(1, Math.ceil(wait / 60000));
    await tg.sendMessage(env, chatId, `You are still resting. Work again in about ${minutes} min.`, replyParams(message));
    return;
  }
  const pay = 10 + Math.floor(Math.random() * 21);
  rec.lastWork = Date.now();
  rec.name = displayName(message.from);
  rec.coins = Number(rec.coins || 0) + pay;
  eco.users[id] = rec;
  await storePut(env, `eco:${chatId}`, eco);
  await tg.sendMessage(env, chatId, `+${pay} coins for the shift. Balance: ${rec.coins}.`, replyParams(message));
}

async function shopGet(env, chatId) {
  const data = await storeGet(env, `shop:${chatId}`);
  return Array.isArray(data) ? data : [];
}

async function shopCommand(message, env, chatId, args) {
  const parts = String(args || "").trim().split(/\s+/).filter(Boolean);
  if (parts[0] === "add") {
    if (!(await requireAdmin(message, env))) {
      await tg.sendMessage(env, chatId, "This command is for admins only.", replyParams(message));
      return;
    }
    const price = Math.floor(Number(parts[parts.length - 1]));
    const name = parts.slice(1, -1).join(" ");
    if (!name || !Number.isFinite(price) || price <= 0) {
      await tg.sendMessage(env, chatId, "Use: shop add <role> <price>, e.g. shop add vip 500", replyParams(message));
      return;
    }
    const items = await shopGet(env, chatId);
    const at = items.findIndex((item) => String(item.name).toLowerCase() === name.toLowerCase());
    const item = { name, price };
    if (at >= 0) items[at] = item;
    else items.push(item);
    await storePut(env, `shop:${chatId}`, items.slice(0, 50));
    await tg.sendMessage(env, chatId, `Added ${escapeHtml(name)} to the shop for ${price} coins.`, { parse_mode: "HTML", ...replyParams(message) });
    return;
  }
  const items = await shopGet(env, chatId);
  if (!items.length) {
    await tg.sendMessage(env, chatId, "The shop is empty. Admins: shop add <role> <price>.", replyParams(message));
    return;
  }
  const body = items.map((item, i) => `${i + 1}. ${escapeHtml(item.name)}: ${item.price} coins`).join("\n");
  await tg.sendMessage(env, chatId, `<b>Shop</b>\n${body}\n\nBuy with: buy <role>`, { parse_mode: "HTML", ...replyParams(message) });
}

async function buyCommand(message, env, chatId, args) {
  const wanted = String(args || "").trim();
  if (!wanted) {
    await tg.sendMessage(env, chatId, "Which item? Send: buy <role>", replyParams(message));
    return;
  }
  const items = await shopGet(env, chatId);
  const item = items.find((row) => String(row.name).toLowerCase() === wanted.toLowerCase());
  if (!item) {
    await tg.sendMessage(env, chatId, `There is no ${escapeHtml(wanted)} in the shop. Send shop to see the list.`, { parse_mode: "HTML", ...replyParams(message) });
    return;
  }
  const eco = await ecoGet(env, chatId);
  const rec = eco.users[String(message.from.id)] || { coins: 0 };
  if (Number(rec.coins || 0) < item.price) {
    await tg.sendMessage(env, chatId, `You need ${item.price} coins and you have ${Number(rec.coins || 0)}.`, replyParams(message));
    return;
  }
  const after = await ecoAdd(env, chatId, message.from, -item.price);
  const bought = (await storeGet(env, `bought:${chatId}`)) || [];
  bought.push({ item: item.name, price: item.price, by: message.from.id, name: displayName(message.from), at: Date.now() });
  await storePut(env, `bought:${chatId}`, bought.slice(-200));
  await tg.sendMessage(
    env,
    chatId,
    `${displayName(message.from)} bought ${escapeHtml(item.name)} for ${item.price} coins. Balance: ${after.coins}.\nAdmins: hand out the role when you can.`,
    { parse_mode: "HTML", ...replyParams(message) }
  );
}

async function onCommand(message, env, text) {
  const chatId = message.chat.id;
  const parsed = parseCommand(text);
  if (!parsed) return;

  const { name, args } = parsed;
  const isGroup = message.chat.type === "group" || message.chat.type === "supergroup";

  if (name === "start") {
    await tg.sendMessage(env, chatId, START_TEXT, {
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: MENU_KEYBOARD },
    });
    return;
  }

  if (name === "help") {
    await tg.sendMessage(env, chatId, HELP_TEXT, replyParams(message));
    return;
  }

  if (name === "id") {
    await tg.sendMessage(
      env,
      chatId,
      `Group: ${chatId}\nYou: ${message.from.id}${message.from.username ? ` (@${message.from.username})` : ""}`,
      replyParams(message)
    );
    return;
  }

  if (name === "ask") {
    if (!args) {
      await tg.sendMessage(env, chatId, "Type your question after the command, e.g. /ask what is DNS?", replyParams(message));
      return;
    }
    const wait = cooling(`ask:${chatId}:${message.from.id}`, 5000);
    if (wait) {
      await tg.sendMessage(env, chatId, `Wait ${wait}s before asking again.`, replyParams(message));
      return;
    }
    const settings = await getSettings(env, chatId);
    if (!settings.ai.enabled) {
      await tg.sendMessage(env, chatId, "AI is turned off in this group.", replyParams(message));
      return;
    }
    const entries = await readLog(env, chatId, 10);
    const result = await safeAI(env, chatId, () =>
      ask(env, { question: args, entries, preferred: settings.ai.provider })
    );
    if (result) await tg.sendMessage(env, chatId, result.text, replyParams(message)).catch(() => {});
    return;
  }

  if (name === "rules") {
    const current = await getSettings(env, chatId);
    const rulesText = current.rules && current.rules.text;
    await tg.sendMessage(
      env,
      chatId,
      rulesText ? `<b>Group rules</b>\n${escapeHtml(rulesText)}` : "No rules set yet. Admins: use setrules followed by the rules.",
      { parse_mode: "HTML", ...replyParams(message) }
    );
    return;
  }

  if (name === "report") {
    await reportToAdmins(message, env);
    return;
  }

  if (name === "translate") {
    const current = await getSettings(env, chatId);
    const source = message.reply_to_message;
    const sourceText = source ? (source.text || source.caption || "") : args;
    if (!sourceText) {
      await tg.sendMessage(env, chatId, "Reply to a message with translate, or type translate followed by the text.", replyParams(message));
      return;
    }
    const wantsAr = /^ar\b/i.test(args);
    const wantsEn = /^en\b/i.test(args);
    const target = wantsAr ? "Arabic" : wantsEn ? "English" : (/[\u0600-\u06FF]/.test(sourceText) ? "English" : "Arabic");
    const body = (wantsAr || wantsEn) ? (args.replace(/^(ar|en)\b/i, "").trim() || sourceText) : sourceText;
    const out = await safeAI(env, chatId, () => translate(env, { text: body, target, preferred: current.ai.provider }));
    if (out) await tg.sendMessage(env, chatId, out.text, replyParams(message)).catch(() => {});
    return;
  }

  if (name === "points" && /^reset\s+weekly/i.test(args)) {
    if (!(await requireAdmin(message, env))) {
      await tg.sendMessage(env, chatId, "This command is for admins only.", replyParams(message));
      return;
    }
    const current = await getSettings(env, chatId);
    const on = /\bon\b/i.test(args);
    await saveSettings(env, chatId, { points: { weeklyReset: on } });
    await tg.sendMessage(env, chatId, on ? "Points reset every Monday at 00:00 UTC." : "Weekly points reset is off.", replyParams(message));
    return;
  }

  if (name === "points" || name === "leaderboard") {
    const current = await getSettings(env, chatId);
    await tg.sendMessage(env, chatId, await leaderboardText(env, chatId, message.from && message.from.id, current), { parse_mode: "HTML", ...replyParams(message) });
    return;
  }

  if (name === "stats") {
    await tg.sendMessage(env, chatId, await statsText(env, chatId), { parse_mode: "HTML", ...replyParams(message) });
    return;
  }

  if (name === "rank") {
    await tg.sendMessage(env, chatId, await rankText(env, chatId, message.from || {}), { parse_mode: "HTML", ...replyParams(message) });
    return;
  }

  if (name === "rep") {
    await giveRep(message, env);
    return;
  }

  if (name === "ticket") {
    await openTicket(message, env);
    return;
  }

  if (name === "suggest") {
    if (!args) {
      await tg.sendMessage(env, chatId, "Type your suggestion after the command.", replyParams(message));
      return;
    }
    const sent = await tg.sendMessage(env, chatId, `<b>Suggestion</b>\n${escapeHtml(args.slice(0, 600))}\n\nby ${escapeHtml(displayName(message.from || {}))}`, {
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: [[{ text: "Yes (0)", callback_data: "sg:y" }, { text: "No (0)", callback_data: "sg:n" }]] },
    });
    if (sent && sent.message_id && env.STATE) {
      await env.STATE.put(`sg:${chatId}:${sent.message_id}`, JSON.stringify({ y: [], n: [] }), { expirationTtl: 7 * 86400 });
    }
    return;
  }

  if (name === "remind") {
    await addReminder(message, env, args);
    return;
  }

  if (name === "summary") {
    if (!(await requireAdmin(message, env))) {
      await tg.sendMessage(env, chatId, "This command is for admins only.", replyParams(message));
      return;
    }
    const wait = cooling(`summary:${chatId}`, 60000);
    if (wait) {
      await tg.sendMessage(env, chatId, `A summary was just made. Wait ${wait}s.`, replyParams(message));
      return;
    }
    const entries = await readLog(env, chatId, 100);
    if (entries.length < 3) {
      await tg.sendMessage(env, chatId, "Not enough messages to summarize yet.", replyParams(message));
      return;
    }
    const settings = await getSettings(env, chatId);
    const result = await safeAI(env, chatId, () =>
      summarize(env, { entries, preferred: settings.ai.provider })
    );
    if (result) {
      await tg.sendMessage(env, chatId, `Summary of the last ${entries.length} messages:\n\n${result.text}`, replyParams(message)).catch(() => {});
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
    "setrules",
    "schedule",
    "quiz",
    "challenge",
    "game",
    "clear",
    "lock",
    "unlock",
    "slowmode",
    "logs",
    "poll",
  ]);
  if (name === "daily") {
    return dailyCommand(message, env, chatId);
  }

  if (name === "balance" || name === "wallet") {
    return balanceCommand(message, env, chatId);
  }

  if (name === "pay") {
    return payCommand(message, env, chatId, args);
  }

  if (name === "top") {
    return topCommand(message, env, chatId);
  }

  if (name === "ttt") {
    return tttCommand(message, env, chatId);
  }

  if (name === "rps") {
    await tg.sendMessage(env, chatId, "<b>Rock paper scissors</b>\nPick your move.", {
      parse_mode: "HTML",
      reply_markup: rpsKeyboard(),
      ...replyParams(message),
    });
    return;
  }

  if (name === "trivia") {
    return triviaCommand(message, env, chatId);
  }

  if (name === "truth" || name === "dare") {
    return truthDareCommand(message, env, chatId, name);
  }

  if (name === "meme") {
    return memeCommand(message, env, chatId);
  }

  if (name === "joke") {
    return jokeCommand(message, env, chatId);
  }

  if (name === "ship") {
    return shipCommand(message, env, chatId, args);
  }

  if (name === "weather") {
    return weatherCommand(message, env, chatId, args);
  }

  if (name === "crypto") {
    return cryptoCommand(message, env, chatId, args);
  }

  if (name === "shorten" || name === "short") {
    return shortenCommand(message, env, chatId, args);
  }

  if (name === "userinfo" || name === "whois") {
    return userInfoCommand(message, env, chatId);
  }

  if (name === "serverinfo" || name === "groupinfo") {
    return serverInfoCommand(message, env, chatId);
  }

  if (name === "give") {
    return giveCommand(message, env, chatId, args);
  }

  if (name === "resetbal") {
    return resetBalCommand(message, env, chatId);
  }

  if (name === "work") {
    return workCommand(message, env, chatId);
  }

  if (name === "shop") {
    return shopCommand(message, env, chatId, args);
  }

  if (name === "buy") {
    return buyCommand(message, env, chatId, args);
  }

  if (!adminCommands.has(name)) {
    await tg.sendMessage(env, chatId, "Unknown command. Type /help.", replyParams(message));
    return;
  }
  if (!isGroup) {
    await tg.sendMessage(env, chatId, "These commands only work inside groups.", replyParams(message));
    return;
  }
  if (!(await requireAdmin(message, env))) {
    await tg.sendMessage(env, chatId, "This command is for admins only.", replyParams(message));
    return;
  }

  const settings = await getSettings(env, chatId);

  switch (name) {
    case "challenge": {
      await challengeCommand(message, env, args, settings);
      return;
    }
    case "game": {
      await gameCommand(message, env, args, settings);
      return;
    }
    case "quiz": {
      await quizCommand(message, env, args, settings);
      return;
    }
    case "clear": {
      const count = Math.min(100, Math.max(1, Number(args) || 50));
      await tg.sendMessage(env, chatId, `Delete the last ${count} messages? This cannot be undone.`, {
        reply_markup: { inline_keyboard: [[{ text: `Confirm clear ${count}`, callback_data: `clr:ok:${count}` }, { text: "Cancel", callback_data: "clr:no" }]] },
      });
      return;
    }
    case "lock": {
      try {
        await tg.api(env, "setChatPermissions", { chat_id: chatId, permissions: { can_send_messages: false } });
        await tg.sendMessage(env, chatId, "Group locked. Only admins can post.", replyParams(message));
      } catch {
        await warnRights(env, chatId);
      }
      return;
    }
    case "unlock": {
      try {
        await tg.api(env, "setChatPermissions", {
          chat_id: chatId,
          permissions: {
            can_send_messages: true, can_send_audios: true, can_send_documents: true,
            can_send_photos: true, can_send_videos: true, can_send_video_notes: true,
            can_send_voice_notes: true, can_send_polls: true, can_send_other_messages: true,
            can_add_web_page_previews: true, can_invite_users: true,
          },
        });
        await tg.sendMessage(env, chatId, "Group unlocked.", replyParams(message));
      } catch {
        await warnRights(env, chatId);
      }
      return;
    }
    case "slowmode": {
      const seconds = Math.max(0, Math.min(600, Number(args) || 0));
      await saveSettings(env, chatId, { slowmode: { seconds } });
      await tg.sendMessage(env, chatId, seconds ? `Slow mode: one message every ${seconds} seconds.` : "Slow mode off.", replyParams(message));
      return;
    }
    case "logs": {
      if (!args || /^off$/i.test(args)) {
        await saveSettings(env, chatId, { logs: { channelId: "" } });
        await tg.sendMessage(env, chatId, "Logs off.", replyParams(message));
        return;
      }
      const target = args.replace(/^set\s+/i, "").trim();
      await saveSettings(env, chatId, { logs: { channelId: target } });
      await tg.sendMessage(env, chatId, `Logs will go to ${escapeHtml(target)}.`, replyParams(message));
      return;
    }
    case "poll": {
      const parts = args.split("|").map((p) => p.trim()).filter(Boolean);
      if (parts.length < 3) {
        await tg.sendMessage(env, chatId, "Format: poll Question | option one | option two", replyParams(message));
        return;
      }
      try {
        await tg.api(env, "sendPoll", {
          chat_id: chatId,
          question: parts[0].slice(0, 300),
          options: parts.slice(1, 11).map((label) => ({ text: label.slice(0, 100) })),
          is_anonymous: false,
        });
      } catch {
        await tg.sendMessage(env, chatId, "Telegram refused the poll. Check the question and options.", replyParams(message));
      }
      return;
    }
    case "settings": {
      await tg.sendMessage(env, chatId, settingsText(settings), {
        parse_mode: "HTML",
        ...replyParams(message),
        reply_markup: {
          inline_keyboard: [
            [
              { text: `${settings.welcome.enabled ? "✅" : "❌"} Welcome`, callback_data: "set:welcome" },
              { text: `${settings.antilink.enabled ? "✅" : "❌"} Anti-link`, callback_data: "set:antilink" },
            ],
            [
              { text: `${settings.antispam.enabled ? "✅" : "❌"} Anti-spam`, callback_data: "set:antispam" },
              { text: `${settings.ai.enabled ? "✅" : "❌"} AI`, callback_data: "set:ai" },
            ],
          ],
        },
      });
      return;
    }
    case "welcome": {
      const on = args.toLowerCase() === "on";
      const off = args.toLowerCase() === "off";
      if (!on && !off) {
        await tg.sendMessage(
          env,
          chatId,
          `Welcome message: ${settings.welcome.enabled ? "on" : "off"}\n\nCurrent text:\n${settings.welcome.text}\n\nPlaceholders: ${WELCOME_PLACEHOLDERS}`,
          replyParams(message)
        );
        return;
      }
      await saveSettings(env, chatId, { welcome: { enabled: on } });
      await tg.sendMessage(env, chatId, on ? "Welcome message enabled." : "Welcome message disabled.", replyParams(message));
      return;
    }
    case "setwelcome": {
      if (!args) {
        await tg.sendMessage(env, chatId, `Type the text after the command. Placeholders: ${WELCOME_PLACEHOLDERS}`, replyParams(message));
        return;
      }
      await saveSettings(env, chatId, { welcome: { text: args.slice(0, 800), enabled: true } });
      await tg.sendMessage(env, chatId, "Welcome message updated.", replyParams(message));
      return;
    }
    case "antilink": {
      const enabled = args.toLowerCase() !== "off";
      await saveSettings(env, chatId, { antilink: { enabled } });
      await tg.sendMessage(env, chatId, enabled ? "Anti-link enabled." : "Anti-link disabled.", replyParams(message));
      return;
    }
    case "allow": {
      if (!args) {
        const list = settings.antilink.allowDomains;
        await tg.sendMessage(env, chatId, list.length ? `Allowed: ${list.join(", ")}` : "No allowed domains.", replyParams(message));
        return;
      }
      const domains = [...new Set([...settings.antilink.allowDomains, args.split(/\s+/)[0].toLowerCase()])];
      await saveSettings(env, chatId, { antilink: { allowDomains: domains } });
      await tg.sendMessage(env, chatId, `Allowed: ${domains.join(", ")}`, replyParams(message));
      return;
    }
    case "unallow": {
      const domains = settings.antilink.allowDomains.filter((d) => d !== args.toLowerCase());
      await saveSettings(env, chatId, { antilink: { allowDomains: domains } });
      await tg.sendMessage(env, chatId, domains.length ? `Allowed: ${domains.join(", ")}` : "No allowed domains.", replyParams(message));
      return;
    }
    case "antispam": {
      const enabled = args.toLowerCase() !== "off";
      await saveSettings(env, chatId, { antispam: { enabled } });
      await tg.sendMessage(env, chatId, enabled ? "Anti-spam enabled." : "Anti-spam disabled.", replyParams(message));
      return;
    }
    case "setflood": {
      const [count, seconds] = args.split(/\s+/).map((n) => Number(n));
      if (!count || !seconds) {
        await tg.sendMessage(env, chatId, "Usage: /setflood 6 10 (messages and seconds)", replyParams(message));
        return;
      }
      await saveSettings(env, chatId, { antispam: { floodMessages: count, floodSeconds: seconds } });
      await tg.sendMessage(env, chatId, `Set: ${count} messages in ${seconds}s.`, replyParams(message));
      return;
    }
    case "addword": {
      if (!args) {
        await tg.sendMessage(env, chatId, "Type the word after the command.", replyParams(message));
        return;
      }
      const words = [...new Set([...settings.antispam.bannedWords, args.toLowerCase()])];
      await saveSettings(env, chatId, { antispam: { bannedWords: words } });
      await tg.sendMessage(env, chatId, `Added: ${args}.`, replyParams(message));
      return;
    }
    case "delword": {
      const words = settings.antispam.bannedWords.filter((w) => w !== args.toLowerCase());
      await saveSettings(env, chatId, { antispam: { bannedWords: words } });
      await tg.sendMessage(env, chatId, `Removed: ${args}.`, replyParams(message));
      return;
    }
    case "words": {
      const words = settings.antispam.bannedWords;
      await tg.sendMessage(env, chatId, words.length ? words.join(", ") : "No banned words.", replyParams(message));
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
          `Current: mute after ${settings.escalation.muteAfter}, ban after ${settings.escalation.banAfter}, mute length ${settings.escalation.muteMinutes} minutes.\nUsage: /setlimits mute=3 ban=5 minutes=60`,
          replyParams(message)
        );
        return;
      }
      const next = await saveSettings(env, chatId, { escalation: patch });
      await tg.sendMessage(
        env,
        chatId,
        `Set: mute after ${next.escalation.muteAfter}, ban after ${next.escalation.banAfter}, mute length ${next.escalation.muteMinutes} minutes.`,
        replyParams(message)
      );
      return;
    }
    case "ai": {
      const enabled = args.toLowerCase() !== "off";
      await saveSettings(env, chatId, { ai: { enabled } });
      await tg.sendMessage(env, chatId, enabled ? "AI enabled." : "AI disabled.", replyParams(message));
      return;
    }
    case "model": {
      const choice = args.toLowerCase();
      if (!["auto", "groq", "gemini"].includes(choice)) {
        await tg.sendMessage(
          env,
          chatId,
          `Current model: ${settings.ai.provider || "auto"}\nChoose: /model auto, /model groq or /model gemini`,
          replyParams(message)
        );
        return;
      }
      await saveSettings(env, chatId, { ai: { provider: choice === "auto" ? null : choice } });
      await tg.sendMessage(env, chatId, `Set: ${choice}.`, replyParams(message));
      return;
    }
    case "warn": {
      const user = targetUser(message);
      if (!user) {
        await tg.sendMessage(env, chatId, "Reply to the member's message or type /warn followed by their id.", replyParams(message));
        return;
      }
      const strikes = await addStrike(env, chatId, user.id);
      const decision = escalationFor(strikes, settings.escalation);
      await tg
        .sendMessage(env, chatId, `${mention(user)} warning ${strikes}. ${decision.text}`, { parse_mode: "HTML" })
        .catch(() => {});
      return;
    }
    case "warns": {
      const user = targetUser(message);
      if (!user) {
        await tg.sendMessage(env, chatId, "Reply to the member's message.", replyParams(message));
        return;
      }
      const strikes = await getStrikes(env, chatId, user.id);
      await tg.sendMessage(env, chatId, `${displayName(user)}: ${strikes} strikes.`, replyParams(message));
      return;
    }
    case "resetwarns": {
      const user = targetUser(message);
      if (!user) {
        await tg.sendMessage(env, chatId, "Reply to the member's message.", replyParams(message));
        return;
      }
      await clearStrikes(env, chatId, user.id);
      await tg.sendMessage(env, chatId, `Strikes cleared for ${displayName(user)}.`, replyParams(message));
      return;
    }
    case "mute": {
      const user = targetUser(message);
      if (!user) {
        await tg.sendMessage(env, chatId, "Reply to the member's message or type their id after the command.", replyParams(message));
        return;
      }
      const minutes = Number(args.split(/\s+/).find((a) => /^\d+$/.test(a))) || Number(settings.escalation.muteMinutes) || 60;
      const until = Math.floor(Date.now() / 1000) + minutes * 60;
      try {
        await tg.restrictChatMember(env, chatId, user.id, null, until);
        await tg.sendMessage(env, chatId, `${displayName(user)} muted for ${minutes} minutes.`, replyParams(message));
      } catch {
        await warnRights(env, chatId);
      }
      return;
    }
    case "unmute": {
      const user = targetUser(message);
      if (!user) {
        await tg.sendMessage(env, chatId, "Reply to the member's message.", replyParams(message));
        return;
      }
      try {
        await tg.unrestrictChatMember(env, chatId, user.id);
        await tg.sendMessage(env, chatId, `${displayName(user)} unmuted.`, replyParams(message));
      } catch {
        await warnRights(env, chatId);
      }
      return;
    }
    case "ban": {
      const user = targetUser(message);
      if (!user) {
        await tg.sendMessage(env, chatId, "Reply to the member's message or type their id after the command.", replyParams(message));
        return;
      }
      try {
        await tg.banChatMember(env, chatId, user.id);
        if (message.reply_to_message) await tg.deleteMessage(env, chatId, message.reply_to_message.message_id).catch(() => {});
        await tg.sendMessage(env, chatId, `${displayName(user)} banned.`, replyParams(message));
      } catch {
        await warnRights(env, chatId);
      }
      return;
    }
    case "unban": {
      const user = targetUser(message);
      if (!user) {
        await tg.sendMessage(env, chatId, "Type the member's id after the command.", replyParams(message));
        return;
      }
      try {
        await tg.unbanChatMember(env, chatId, user.id);
        await tg.sendMessage(env, chatId, `${displayName(user)} unbanned.`, replyParams(message));
      } catch {
        await warnRights(env, chatId);
      }
      return;
    }
    case "kick": {
      const user = targetUser(message);
      if (!user) {
        await tg.sendMessage(env, chatId, "Reply to the member's message or type their id after the command.", replyParams(message));
        return;
      }
      try {
        await tg.banChatMember(env, chatId, user.id);
        await tg.unbanChatMember(env, chatId, user.id);
        await tg.sendMessage(env, chatId, `${displayName(user)} removed from the group.`, replyParams(message));
      } catch {
        await warnRights(env, chatId);
      }
      return;
    }
    case "pin": {
      const target = message.reply_to_message;
      if (!target) {
        await tg.sendMessage(env, chatId, "Reply to the message you want to pin.", replyParams(message));
        return;
      }
      try {
        await tg.pinChatMessage(env, chatId, target.message_id, true);
        await tg.sendMessage(env, chatId, "Pinned.", replyParams(message));
      } catch {
        await warnRights(env, chatId);
      }
      return;
    }
    case "del": {
      const target = message.reply_to_message;
      if (!target) {
        await tg.sendMessage(env, chatId, "Reply to the message you want to delete.", replyParams(message));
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
    "<b>Group settings</b>",
    `Welcome message: ${settings.welcome.enabled ? "on" : "off"}`,
    `Anti-link: ${settings.antilink.enabled ? "on" : "off"}${settings.antilink.allowDomains.length ? ` (allowed: ${settings.antilink.allowDomains.join(", ")})` : ""}`,
    `Anti-spam: ${settings.antispam.enabled ? "on" : "off"} (${settings.antispam.floodMessages} messages / ${settings.antispam.floodSeconds}s)`,
    `Banned words: ${settings.antispam.bannedWords.length}`,
    `Ladder: warn -> mute after ${settings.escalation.muteAfter} -> ban after ${settings.escalation.banAfter} (mute ${settings.escalation.muteMinutes} minutes)`,
    `AI: ${settings.ai.enabled ? "on" : "off"} (${settings.ai.provider || "auto"})`,
  ].join("\n");
}


async function reportToAdmins(message, env) {
  const chat = message.chat;
  const chatId = chat.id;
  const target = message.reply_to_message;
  if (!target) {
    await tg.sendMessage(env, chatId, "Reply to the message you want to report.", replyParams(message));
    return;
  }
  let admins = [];
  try {
    admins = await tg.getChatAdministrators(env, chatId);
  } catch {
    admins = [];
  }
  const internal = String(chatId).replace(/^-100/, "");
  const link = `https://t.me/c/${internal}/${target.message_id}`;
  const reporter = displayName(message.from || {});
  const author = displayName(target.from || {});
  const body = (target.text || target.caption || "(no text)").slice(0, 300);
  const text = [
    "<b>Report</b>",
    `From: ${escapeHtml(reporter)}`,
    `About: ${escapeHtml(author)}`,
    `Message: ${escapeHtml(body)}`,
    link,
  ].join("\n");
  let sent = 0;
  for (const admin of admins) {
    if (!admin || !admin.user || admin.user.is_bot) continue;
    try {
      await tg.sendMessage(env, admin.user.id, text, { parse_mode: "HTML" });
      sent += 1;
    } catch {
      /* admin may not have started the bot */
    }
  }
  await tg.sendMessage(
    env,
    chatId,
    sent ? "Report sent to the admins." : "I could not reach the admins privately. They need to start a chat with me first.",
    replyParams(message)
  );
}

async function statsText(env, chatId) {
  let members = "unknown";
  try {
    members = String(await tg.getChatMemberCount(env, chatId));
  } catch {
    members = "unknown";
  }
  const log = await readLog(env, chatId, 120);
  const dayStart = new Date();
  dayStart.setHours(0, 0, 0, 0);
  const today = log.filter((e) => e.ts >= dayStart.getTime());
  const counts = new Map();
  for (const e of today) {
    const key = e.name || String(e.userId);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
  let joins = 0;
  try {
    const keys = await kvList(env, `join:${chatId}:`);
    for (const key of keys) {
      joins += Number((await env.STATE.get(key)) || 0);
    }
  } catch {
    joins = 0;
  }
  return [
    "<b>Group stats</b>",
    `Members: ${members}`,
    `Messages today: ${today.length}`,
    `New members this week: ${joins}`,
    "",
    "Top posters today:",
    ...(top.length ? top.map(([name, n], i) => `${i + 1}. ${escapeHtml(name)} - ${n}`) : ["no messages yet"]),
  ].join("\n");
}

async function kvList(env, prefix) {
  if (!env.STATE || typeof env.STATE.list !== "function") return [];
  const out = [];
  let cursor;
  do {
    const page = await env.STATE.list({ prefix, cursor });
    for (const key of page.keys || []) out.push(key.name);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return out;
}

async function bumpJoin(env, chatId) {
  if (!env.STATE) return;
  const day = new Date().toISOString().slice(0, 10);
  const key = `join:${chatId}:${day}`;
  try {
    const current = Number((await env.STATE.get(key)) || 0);
    await env.STATE.put(key, String(current + 1), { expirationTtl: 8 * 24 * 3600 });
  } catch {
    /* counter is best effort */
  }
}

async function scheduleCommand(message, env, args) {
  const chatId = message.chat.id;
  const parsed = args.match(/^(daily|weekly)\s+(?:(mon|tue|wed|thu|fri|sat|sun)\s+)?(\d{1,2}:\d{2})\s+([\s\S]+)$/i);
  if (!parsed) {
    await tg.sendMessage(
      env,
      chatId,
      "Usage: schedule daily 09:00 Your text, or schedule weekly mon 09:00 Your text. Times are UTC.",
      replyParams(message)
    );
    return;
  }
  const kind = parsed[1].toLowerCase();
  const days = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
  const dow = kind === "weekly" ? days.indexOf((parsed[2] || "mon").toLowerCase()) : null;
  const [hh, mm] = parsed[3].split(":").map(Number);
  const text = parsed[4].trim();
  const settings = await getSettings(env, chatId);
  const list = Array.isArray(settings.schedule && settings.schedule.items) ? settings.schedule.items : [];
  list.push({ id: Date.now(), kind, dow, time: `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`, text: text.slice(0, 500), lastRun: "" });
  await saveSettings(env, chatId, { schedule: { items: list.slice(-20) } });
  await tg.sendMessage(env, chatId, "Scheduled. I will post it on time (UTC).", replyParams(message));
}

async function runSchedules(env) {
  const keys = await kvList(env, "g:");
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  const hhmm = `${String(now.getUTCHours()).padStart(2, "0")}:${String(now.getUTCMinutes()).padStart(2, "0")}`;
  for (const key of keys) {
    const chatId = key.slice(2);
    const settings = await getSettings(env, chatId);
    const items = settings.schedule && settings.schedule.items;
    if (!Array.isArray(items) || !items.length) continue;
    let changed = false;
    for (const item of items) {
      if (item.time !== hhmm) continue;
      if (item.kind === "weekly" && item.dow !== now.getUTCDay()) continue;
      if (item.lastRun === today) continue;
      try {
        await tg.sendMessage(env, chatId, item.text);
        item.lastRun = today;
        changed = true;
      } catch {
        /* group may be gone */
      }
    }
    if (changed) await saveSettings(env, chatId, { schedule: { items } });
  }
}

async function runCaptchaSweep(env) {
  const keys = await kvList(env, "cap:");
  const now = Date.now();
  for (const key of keys) {
    const raw = await env.STATE.get(key);
    if (!raw) continue;
    let entry;
    try {
      entry = JSON.parse(raw);
    } catch {
      await env.STATE.delete(key);
      continue;
    }
    if (entry.deadline > now) continue;
    try {
      await tg.banChatMember(env, entry.chatId, entry.userId);
      await tg.unbanChatMember(env, entry.chatId, entry.userId);
    } catch {
      /* no rights, nothing else to do */
    }
    await env.STATE.delete(key);
  }
}


function quizKeyboard(options) {
  return options.map((label, index) => [{ text: label.slice(0, 60), callback_data: `qz:${index}` }]);
}

async function postQuiz(env, chatId, question, preferred) {
  const options = [question.correct, ...(question.wrongs || [])].filter(Boolean).slice(0, 4);
  for (let i = options.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [options[i], options[j]] = [options[j], options[i]];
  }
  const correctIndex = options.indexOf(question.correct);
  const header = question.ai ? "<b>Quiz (AI-generated question)</b>" : "<b>Quiz</b>";
  const sent = await tg.sendMessage(env, chatId, `${header}\n${escapeHtml(question.q)}\n\nFirst correct answer earns a point.`, {
    parse_mode: "HTML",
    reply_markup: { inline_keyboard: quizKeyboard(options) },
  });
  const messageId = sent && sent.message_id;
  if (messageId && env.STATE) {
    await env.STATE.put(`qa:${chatId}:${messageId}`, JSON.stringify({ correct: correctIndex, winner: null }), { expirationTtl: 3600 });
  }
  return messageId;
}

async function quizCommand(message, env, args, settings) {
  const chatId = message.chat.id;
  const lower = args.toLowerCase();
  if (!lower || lower === "ai") {
    const bank = (settings.quiz && settings.quiz.bank) || [];
    if (!lower && bank.length) {
      const pick = bank[Math.floor(Math.random() * bank.length)];
      await postQuiz(env, chatId, { q: pick.q, correct: pick.correct, wrongs: pick.wrongs, ai: false }, settings.ai.provider);
      return;
    }
    const out = await safeAI(env, chatId, () => makeQuiz(env, { preferred: settings.ai.provider }));
    if (!out) return;
    let parsed = null;
    try {
      const match = out.text.match(/\{[\s\S]*\}/);
      parsed = match ? JSON.parse(match[0]) : null;
    } catch {
      parsed = null;
    }
    if (!parsed || !parsed.q || !parsed.correct) {
      await tg.sendMessage(env, chatId, "I could not build a question just now. Try again, or add one with: quiz add question | correct | wrong | wrong", replyParams(message));
      return;
    }
    await postQuiz(env, chatId, { q: parsed.q, correct: parsed.correct, wrongs: parsed.wrongs || [], ai: true }, settings.ai.provider);
    return;
  }
  if (lower.startsWith("add ")) {
    const parts = args.slice(4).split("|").map((p) => p.trim()).filter(Boolean);
    if (parts.length < 3) {
      await tg.sendMessage(env, chatId, "Format: quiz add question | correct answer | wrong answer | wrong answer", replyParams(message));
      return;
    }
    const bank = (settings.quiz && settings.quiz.bank) || [];
    bank.push({ q: parts[0].slice(0, 300), correct: parts[1].slice(0, 100), wrongs: parts.slice(2, 5).map((p) => p.slice(0, 100)) });
    await saveSettings(env, chatId, { quiz: { bank: bank.slice(-200) } });
    await tg.sendMessage(env, chatId, `Added. The bank has ${Math.min(bank.length, 200)} questions.`, replyParams(message));
    return;
  }
  if (lower.startsWith("daily")) {
    const rest = args.slice(5).trim();
    if (!rest || /^off$/i.test(rest)) {
      await saveSettings(env, chatId, { quiz: { daily: "" } });
      await tg.sendMessage(env, chatId, "Daily quiz off.", replyParams(message));
      return;
    }
    const match = rest.match(/^(\d{1,2}):(\d{2})$/);
    if (!match) {
      await tg.sendMessage(env, chatId, "Format: quiz daily 09:00 (UTC), or quiz daily off", replyParams(message));
      return;
    }
    await saveSettings(env, chatId, { quiz: { daily: `${String(match[1]).padStart(2, "0")}:${match[2]}` } });
    await tg.sendMessage(env, chatId, `Daily quiz set for ${match[1].padStart(2, "0")}:${match[2]} UTC.`, replyParams(message));
    return;
  }
  await tg.sendMessage(env, chatId, "Quiz commands: quiz, quiz ai, quiz add question | correct | wrong | wrong, quiz daily 09:00, quiz daily off", replyParams(message));
}

async function addPoint(env, chatId, userId, name) {
  if (!env.STATE) return;
  const key = `p:${chatId}:${userId}`;
  const current = Number((await env.STATE.get(key)) || 0);
  await env.STATE.put(key, String(current + 1));
  await env.STATE.put(`pn:${chatId}:${userId}`, String(name || "member"));
}

async function leaderboardText(env, chatId, askerId, settings) {
  const rows = [];
  try {
    const keys = await kvList(env, `p:${chatId}:`);
    for (const key of keys) {
      const score = Number((await env.STATE.get(key)) || 0);
      const name = (await env.STATE.get(`pn:${chatId}:${key.split(":").pop()}`)) || "member";
      rows.push({ id: key.split(":").pop(), name, score });
    }
  } catch {
    rows.push();
  }
  rows.sort((a, b) => b.score - a.score);
  const lines = rows.slice(0, 10).map((r, i) => `${i + 1}. ${escapeHtml(r.name)} - ${r.score}`);
  const own = rows.findIndex((r) => String(r.id) === String(askerId));
  return [
    "<b>Leaderboard</b>",
    ...(lines.length ? lines : ["No points yet. Answer a quiz to start."]),
    "",
    own >= 0 ? `Your rank: ${own + 1} with ${rows[own].score} points` : "You are not on the board yet.",
  ].join("\n");
}

async function runDailyQuizzes(env) {
  const keys = await kvList(env, "g:");
  const now = new Date();
  const hhmm = `${String(now.getUTCHours()).padStart(2, "0")}:${String(now.getUTCMinutes()).padStart(2, "0")}`;
  const today = now.toISOString().slice(0, 10);
  for (const key of keys) {
    const chatId = key.slice(2);
    const settings = await getSettings(env, chatId);
    if (!settings.quiz || !settings.quiz.daily || settings.quiz.daily !== hhmm) continue;
    if (settings.quiz.lastRun === today) continue;
    const bank = settings.quiz.bank || [];
    if (!bank.length) continue;
    const pick = bank[Math.floor(Math.random() * bank.length)];
    try {
      await postQuiz(env, chatId, { q: pick.q, correct: pick.correct, wrongs: pick.wrongs, ai: false }, settings.ai.provider);
      await saveSettings(env, chatId, { quiz: { lastRun: today } });
    } catch {
      /* group may be gone */
    }
  }
}


const GAME_WORDS = [
  "garden", "planet", "silver", "winter", "rocket", "pencil", "bridge", "island", "forest", "castle",
  "engine", "dragon", "market", "window", "purple", "bottle", "camera", "monkey", "ticket", "yellow",
  "hammer", "soccer", "coffee", "dollar", "thunder", "library", "mountain", "hospital", "umbrella", "language",
];

function scramble(word) {
  const letters = word.split("");
  for (let i = letters.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [letters[i], letters[j]] = [letters[j], letters[i]];
  }
  const out = letters.join("");
  return out === word ? scramble(word) : out;
}

async function challengeCommand(message, env, args, settings) {
  const chatId = message.chat.id;
  const current = settings.challenge || {};
  if (!args || /^status$/i.test(args)) {
    if (!current.title) {
      await tg.sendMessage(env, chatId, "No challenge running. Admins: challenge set Title | days (or | 2026-12-15).", replyParams(message));
      return;
    }
    await tg.sendMessage(env, chatId, `<b>Challenge</b>\n${escapeHtml(current.title)}\nEnds: ${escapeHtml(current.deadline)}\nJoined: ${(current.participants || []).length}`, { parse_mode: "HTML", ...replyParams(message) });
    return;
  }
  if (/^end$/i.test(args)) {
    await closeChallenge(env, chatId, "ended by an admin");
    return;
  }
  const setMatch = args.match(/^set\s+([\s\S]+?)\s*\|\s*(\d{1,3}|\d{4}-\d{2}-\d{2})$/i);
  if (!setMatch) {
    await tg.sendMessage(env, chatId, "Format: challenge set Title | days, or challenge set Title | 2026-12-15, challenge end", replyParams(message));
    return;
  }
  const title = setMatch[1].trim().slice(0, 300);
  const raw = setMatch[2];
  const deadline = /^\d{4}-\d{2}-\d{2}$/.test(raw)
    ? raw
    : new Date(Date.now() + Number(raw) * 86400000).toISOString().slice(0, 10);
  await saveSettings(env, chatId, { challenge: { title, deadline, startedAt: Date.now(), reminded: false, participants: [] } });
  await tg.sendMessage(env, chatId, `<b>Weekly challenge</b>\n${escapeHtml(title)}\nDeadline: ${deadline}\n\nTap Join to take part.`, {
    parse_mode: "HTML",
    reply_markup: { inline_keyboard: [[{ text: "Join", callback_data: "ch:join" }]] },
  });
}

async function closeChallenge(env, chatId, reason) {
  const settings = await getSettings(env, chatId);
  const current = settings.challenge || {};
  if (!current.title) {
    await tg.sendMessage(env, chatId, "No challenge running.");
    return;
  }
  const names = (current.participants || []).map((p) => p.name).filter(Boolean);
  await tg.sendMessage(env, chatId, [
    `<b>Challenge closed</b> (${escapeHtml(reason)})`,
    escapeHtml(current.title),
    `Took part: ${names.length}`,
    ...(names.length ? [escapeHtml(names.slice(0, 40).join(", "))] : []),
  ].join("\n"), { parse_mode: "HTML" });
  await saveSettings(env, chatId, { challenge: { title: "", deadline: "", startedAt: 0, reminded: false, participants: [] } });
}

async function gameCommand(message, env, args, settings) {
  const chatId = message.chat.id;
  if (/^stop$/i.test(args)) {
    if (env.STATE) await env.STATE.delete(`game:${chatId}`);
    await tg.sendMessage(env, chatId, "Round stopped.", replyParams(message));
    return;
  }
  const word = GAME_WORDS[Math.floor(Math.random() * GAME_WORDS.length)];
  if (env.STATE) {
    await env.STATE.put(`game:${chatId}`, JSON.stringify({ answer: word, expiresAt: Date.now() + 5 * 60000 }), { expirationTtl: 600 });
  }
  await tg.sendMessage(env, chatId, `Word round: unscramble this word and type it in the group.\n\n<b>${scramble(word).toUpperCase()}</b>\n\nFive minutes. First correct guess earns a point and a streak.`, { parse_mode: "HTML" });
}

async function checkGuess(env, chatId, message, text) {
  if (!env.STATE || !text) return false;
  let game = null;
  try {
    game = JSON.parse((await env.STATE.get(`game:${chatId}`)) || "null");
  } catch {
    game = null;
  }
  if (!game || !game.answer) return false;
  if (Date.now() > game.expiresAt) {
    await env.STATE.delete(`game:${chatId}`).catch(() => {});
    return false;
  }
  if (String(text).trim().toLowerCase() !== String(game.answer).toLowerCase()) return false;
  const user = message.from || {};
  await env.STATE.delete(`game:${chatId}`).catch(() => {});
  await addPoint(env, chatId, user.id, displayName(user));
  const streakKey = `st:${chatId}:${user.id}`;
  const streak = Number((await env.STATE.get(streakKey)) || 0) + 1;
  await env.STATE.put(streakKey, String(streak));
  await tg.sendMessage(env, chatId, `${escapeHtml(displayName(user))} got it: <b>${escapeHtml(game.answer)}</b>. Streak: ${streak}.`, { parse_mode: "HTML" }).catch(() => {});
  return true;
}

async function runChallenges(env) {
  const keys = await kvList(env, "g:");
  const today = new Date().toISOString().slice(0, 10);
  for (const key of keys) {
    const chatId = key.slice(2);
    const settings = await getSettings(env, chatId);
    const c = settings.challenge || {};
    if (!c.title) continue;
    if (c.deadline && today > c.deadline) {
      await closeChallenge(env, chatId, "deadline reached").catch(() => {});
      continue;
    }
    if (!c.reminded && c.startedAt) {
      const total = new Date(`${c.deadline}T00:00:00Z`).getTime() - c.startedAt;
      if (total > 0 && Date.now() - c.startedAt >= total / 2) {
        await tg.sendMessage(env, chatId, `<b>Challenge reminder</b>\n${escapeHtml(c.title)}\nDeadline: ${escapeHtml(c.deadline)}\nJoined so far: ${(c.participants || []).length}`, { parse_mode: "HTML" }).catch(() => {});
        await saveSettings(env, chatId, { challenge: { reminded: true } });
      }
    }
  }
}

async function runWeeklyReset(env) {
  const keys = await kvList(env, "g:");
  const now = new Date();
  const stamp = `${now.toISOString().slice(0, 10)}`;
  const monday = now.getUTCDay() === 1;
  for (const key of keys) {
    const chatId = key.slice(2);
    const settings = await getSettings(env, chatId);
    if (!settings.points || !settings.points.weeklyReset) continue;
    if (!monday || settings.points.lastReset === stamp) continue;
    for (const pkey of await kvList(env, `p:${chatId}:`)) {
      await env.STATE.delete(pkey).catch(() => {});
    }
    await saveSettings(env, chatId, { points: { lastReset: stamp } });
    await tg.sendMessage(env, chatId, "Weekly points reset. New week, new leaderboard.").catch(() => {});
  }
}

async function editMessageSafe(env, chatId, messageId, text, extra) {
  try {
    await tg.editMessageText(env, chatId, messageId, text, extra);
    return true;
  } catch (err) {
    const message = String((err && err.message) || "");
    // Telegram throws when the new text equals the current one; the view is
    // already correct, so treat it as success instead of a dead button.
    if (/message is not modified/i.test(message)) return true;
    console.error("editMessageText failed", message.slice(0, 200));
    return false;
  }
}


const lastMessageAt = new Map();

function levelFor(xp) {
  return Math.max(0, Math.floor(Math.sqrt(Math.max(0, xp) / 50)));
}

function xpForLevel(level) {
  return level * level * 50;
}

async function rankText(env, chatId, user) {
  let xp = 0;
  let rep = 0;
  if (env.STATE) {
    xp = Number((await env.STATE.get(`xp:${chatId}:${user.id}`)) || 0);
    rep = Number((await env.STATE.get(`rep:${chatId}:${user.id}`)) || 0);
  }
  const level = levelFor(xp);
  const next = xpForLevel(level + 1);
  const prev = xpForLevel(level);
  const pct = next > prev ? Math.min(100, Math.round(((xp - prev) / (next - prev)) * 100)) : 0;
  const filled = Math.round(pct / 10);
  return [
    `<b>${escapeHtml(displayName(user))}</b>`,
    `Level ${level} - ${xp} XP`,
    `[${"=".repeat(filled)}${"-".repeat(10 - filled)}] ${pct}% to level ${level + 1}`,
    `Rep: ${rep}`,
  ].join("\n");
}

async function awardXp(env, chatId, user, settings) {
  if (!env.STATE || !settings.xp || settings.xp.enabled === false) return;
  const key = `xp:${chatId}:${user.id}`;
  const coolKey = `xpc:${chatId}:${user.id}`;
  const now = Date.now();
  const last = Number((await env.STATE.get(coolKey)) || 0);
  const cooldown = Number(settings.xp.cooldownSeconds || 60) * 1000;
  if (now - last < cooldown) return;
  await env.STATE.put(coolKey, String(now), { expirationTtl: 86400 });
  const current = Number((await env.STATE.get(key)) || 0);
  await env.STATE.put(key, String(current + Number(settings.xp.perMessage || 5)));
}

async function giveRep(message, env) {
  const chatId = message.chat.id;
  const target = message.reply_to_message && message.reply_to_message.from;
  if (!target) {
    await tg.sendMessage(env, chatId, "Reply to the message of the member you want to give rep to.", replyParams(message));
    return;
  }
  const giver = message.from || {};
  if (String(target.id) === String(giver.id)) {
    await tg.sendMessage(env, chatId, "You cannot give rep to yourself.", replyParams(message));
    return;
  }
  if (env.STATE) {
    const guard = `repg:${chatId}:${giver.id}:${target.id}`;
    if (await env.STATE.get(guard)) {
      await tg.sendMessage(env, chatId, "You already gave rep to that member today.", replyParams(message));
      return;
    }
    await env.STATE.put(guard, "1", { expirationTtl: 86400 });
    const key = `rep:${chatId}:${target.id}`;
    const current = Number((await env.STATE.get(key)) || 0);
    await env.STATE.put(key, String(current + 1));
  }
  await tg.sendMessage(env, chatId, `${escapeHtml(displayName(target))} got rep from ${escapeHtml(displayName(giver))}.`, { parse_mode: "HTML" });
}

async function openTicket(message, env) {
  const chat = message.chat;
  const chatId = chat.id;
  const user = message.from || {};
  if (chat.is_forum) {
    try {
      const topic = await tg.api(env, "createForumTopic", { chat_id: chatId, name: `ticket ${displayName(user)}`.slice(0, 120) });
      const link = topic && topic.message_thread_id ? `https://t.me/c/${String(chatId).replace(/^-100/, "")}/${topic.message_thread_id}` : "";
      await tg.sendMessage(env, chatId, link ? `Ticket opened: ${link}` : "Ticket opened in a new topic.", { reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true } });
      return;
    } catch {
      await tg.sendMessage(env, chatId, "I could not open a topic. I need the Manage Topics permission.", replyParams(message));
      return;
    }
  }
  try {
    const invite = await tg.api(env, "createChatInviteLink", { chat_id: chatId, name: `support ${displayName(user)}`.slice(0, 32), member_limit: 1 });
    await tg.sendMessage(env, user.id, `Support room for ${chat.title || "the group"}: ${invite.invite_link}`).catch(() => {});
    const admins = await tg.getChatAdministrators(env, chatId).catch(() => []);
    for (const admin of admins) {
      if (!admin || !admin.user || admin.user.is_bot) continue;
      await tg.sendMessage(env, admin.user.id, `Ticket from ${displayName(user)} in ${chat.title || chatId}: ${invite.invite_link}`).catch(() => {});
    }
    await tg.sendMessage(env, chatId, "Ticket opened. I sent the details to the admins privately.", replyParams(message));
  } catch {
    await tg.sendMessage(env, chatId, "I could not create an invite. I need the Invite Users permission.", replyParams(message));
  }
}

async function addReminder(message, env, args) {
  const chatId = message.chat.id;
  const match = args.match(/^(\d{1,4})\s*(m|min|h|d)\s+([\s\S]+)$/i);
  if (!match) {
    await tg.sendMessage(env, chatId, "Format: remind 1h take the bins (m, h or d).", replyParams(message));
    return;
  }
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  const ms = unit.startsWith("m") ? amount * 60000 : unit === "h" ? amount * 3600000 : amount * 86400000;
  if (!env.STATE) {
    await tg.sendMessage(env, chatId, "Reminders need the KV namespace.", replyParams(message));
    return;
  }
  const due = Date.now() + ms;
  const key = `rem:${chatId}:${due}:${message.message_id}`;
  await env.STATE.put(key, JSON.stringify({ chatId, due, text: match[3].slice(0, 400), by: displayName(message.from || {}) }), { expirationTtl: Math.ceil(ms / 1000) + 3600 });
  await tg.sendMessage(env, chatId, `Reminder set for ${match[1]}${unit}.`, replyParams(message));
}

async function runReminders(env) {
  const keys = await kvList(env, "rem:");
  const now = Date.now();
  for (const key of keys) {
    let entry = null;
    try {
      entry = JSON.parse((await env.STATE.get(key)) || "null");
    } catch {
      entry = null;
    }
    if (!entry) continue;
    if (entry.due > now) continue;
    await tg.sendMessage(env, entry.chatId, `Reminder for ${escapeHtml(entry.by || "someone")}: ${escapeHtml(entry.text)}`, { parse_mode: "HTML" }).catch(() => {});
    await env.STATE.delete(key).catch(() => {});
  }
}

async function logEvent(env, chatId, text) {
  const settings = await getSettings(env, chatId).catch(() => null);
  const channel = settings && settings.logs && settings.logs.channelId;
  if (!channel) return;
  await tg.sendMessage(env, channel, text, { parse_mode: "HTML" }).catch(() => {});
}

async function handleCallback(query, env) {
  const data = (query && query.data) || "";
  const chatId = query && query.message ? query.message.chat.id : null;
  const messageId = query && query.message ? query.message.message_id : null;
  const userId = query && query.from ? query.from.id : null;

  const known = ["set:", "menu:", "cap:", "qz:", "ch:", "clr:", "sg:", "ttt:", "rps:", "td:", "jk:", "rb:"].some((prefix) => data.startsWith(prefix));
  if (!chatId || !known) {
    await tg.answerCallbackQuery(env, query.id);
    return;
  }

  if (data === "ch:join") {
    const settings = await getSettings(env, chatId);
    const current = settings.challenge || {};
    if (!current.title) {
      await tg.answerCallbackQuery(env, query.id, "No challenge running.");
      return;
    }
    const user = query.from || {};
    const list = Array.isArray(current.participants) ? current.participants : [];
    if (list.some((p) => String(p.id) === String(user.id))) {
      await tg.answerCallbackQuery(env, query.id, "You are already in.");
      return;
    }
    list.push({ id: user.id, name: displayName(user) });
    await saveSettings(env, chatId, { challenge: { participants: list.slice(-500) } });
    await tg.answerCallbackQuery(env, query.id, "You are in.");
    return;
  }

  if (data.startsWith("qz:")) {
    const index = Number(data.slice(3));
    const key = `qa:${chatId}:${messageId}`;
    let entry = null;
    try {
      entry = env.STATE ? JSON.parse((await env.STATE.get(key)) || "null") : null;
    } catch {
      entry = null;
    }
    if (!entry) {
      await tg.answerCallbackQuery(env, query.id, "This quiz has closed.");
      return;
    }
    if (entry.winner) {
      await tg.answerCallbackQuery(env, query.id, "Someone already answered first.");
      return;
    }
    if (index !== entry.correct) {
      await tg.answerCallbackQuery(env, query.id, "Not quite, try again.");
      return;
    }
    const user = query.from || {};
    entry.winner = user.id;
    if (env.STATE) await env.STATE.put(key, JSON.stringify(entry), { expirationTtl: 3600 });
    await addPoint(env, chatId, user.id, displayName(user));
    await tg.answerCallbackQuery(env, query.id, "Correct! Point for you.");
    if (messageId) {
      await editMessageSafe(env, chatId, messageId, `<b>Quiz</b>\n${escapeHtml(displayName(user))} answered first and earned a point.`, { parse_mode: "HTML" });
    }
    return;
  }

  if (data.startsWith("rb:")) {
    const parts = data.split(":");
    if (parts[1] !== "yes") {
      await tg.answerCallbackQuery(env, query.id, "Cancelled.");
      if (messageId) await tg.deleteMessage(env, chatId, messageId).catch(() => {});
      return;
    }
    const target = parts[2] || "all";
    const issuer = parts[3] || "";
    const me = query.from || {};
    const isIssuer = String(me.id) === String(issuer);
    const member = query.message.chat.type === "private" ? null : await getMember(env, chatId, me.id, tg.getChatMember);
    if (!isIssuer && query.message.chat.type !== "private" && !isAdminMember(member)) {
      await tg.answerCallbackQuery(env, query.id, "Admins only.");
      return;
    }
    await ecoReset(env, chatId, target === "all" ? null : target);
    await tg.answerCallbackQuery(env, query.id, "Balances reset.");
    if (messageId) {
      await editMessageSafe(env, chatId, messageId, target === "all" ? "Coin balances reset for the whole group." : "Coin balance reset for that member.");
    }
    return;
  }

  if (data.startsWith("ttt:")) {
    const index = Number(data.slice(4));
    const game = await storeGet(env, `ttg:${chatId}`);
    if (!game || !Array.isArray(game.board)) {
      await tg.answerCallbackQuery(env, query.id, "No game running.");
      return;
    }
    const me = query.from || {};
    const isX = String(me.id) === String(game.x);
    const isO = game.bot ? false : String(me.id) === String(game.o);
    if ((game.turn === "X" && !isX) || (game.turn === "O" && !isO)) {
      await tg.answerCallbackQuery(env, query.id, "Not your turn.");
      return;
    }
    if (!(index >= 0 && index < 9) || game.board[index] !== " ") {
      await tg.answerCallbackQuery(env, query.id, "That square is taken.");
      return;
    }
    game.board[index] = game.turn;
    let outcome = tttWinner(game.board);
    if (!outcome && game.bot && game.board.some((cell) => cell === " ")) {
      const move = tttBotMove(game.board);
      if (move >= 0) game.board[move] = "O";
      outcome = tttWinner(game.board);
    }
    await tg.answerCallbackQuery(env, query.id, "Played.");
    if (outcome) {
      await storeDel(env, `ttg:${chatId}`);
      const line = outcome === "draw" ? "It is a draw." : `${outcome === "X" ? game.xName : game.oName} wins!`;
      if (messageId) {
        await editMessageSafe(env, chatId, messageId, `<b>Tic tac toe</b>\n${escapeHtml(line)}`, { parse_mode: "HTML" });
      }
      return;
    }
    game.turn = game.turn === "X" ? "O" : "X";
    await storePut(env, `ttg:${chatId}`, game, 900);
    const turnName = game.turn === "X" ? game.xName : game.oName;
    if (messageId) {
      await editMessageSafe(
        env,
        chatId,
        messageId,
        `<b>Tic tac toe</b>\n${escapeHtml(game.xName)} (X) vs ${escapeHtml(game.oName)} (O)\nTurn: ${escapeHtml(turnName)}`,
        { parse_mode: "HTML", reply_markup: tttKeyboard(game.board) }
      );
    }
    return;
  }

  if (data.startsWith("rps:")) {
    const move = data.slice(4);
    if (!RPS_MOVES.includes(move)) {
      await tg.answerCallbackQuery(env, query.id, "Pick rock, paper or scissors.");
      return;
    }
    const botMove = pickFrom(RPS_MOVES);
    await tg.answerCallbackQuery(env, query.id, `Bot picked ${botMove}.`);
    const me = query.from || {};
    const verdict = move === botMove ? "Draw." : RPS_BEATS[move] === botMove ? "You win." : "Bot wins.";
    if (messageId) {
      await editMessageSafe(
        env,
        chatId,
        messageId,
        `<b>Rock paper scissors</b>\n${escapeHtml(displayName(me))}: ${move}\nBot: ${botMove}\n${verdict}`,
        { parse_mode: "HTML", reply_markup: rpsKeyboard() }
      );
    }
    return;
  }

  if (data.startsWith("td:")) {
    const kind = data.slice(3) === "dare" ? "dare" : "truth";
    await tg.answerCallbackQuery(env, query.id, kind === "dare" ? "New dare." : "New truth.");
    const list = kind === "dare" ? DARE_PROMPTS : TRUTH_PROMPTS;
    if (messageId) {
      await editMessageSafe(
        env,
        chatId,
        messageId,
        `<b>${kind === "dare" ? "Dare" : "Truth"}</b>\n${escapeHtml(pickFrom(list))}`,
        {
          parse_mode: "HTML",
          reply_markup: {
            inline_keyboard: [
              [
                { text: "Another truth", callback_data: "td:truth" },
                { text: "Another dare", callback_data: "td:dare" },
              ],
            ],
          },
        }
      );
    }
    return;
  }

  if (data.startsWith("jk:")) {
    const kind = data.slice(3);
    await tg.answerCallbackQuery(env, query.id, "Here is another.");
    const body = kind === "joke" ? pickFrom(JOKES) : pickFrom(MEMES);
    if (messageId) {
      await editMessageSafe(env, chatId, messageId, escapeHtml(body), {
        reply_markup: { inline_keyboard: [[{ text: kind === "joke" ? "Another joke" : "Another one", callback_data: `jk:${kind}` }]] },
      });
    }
    return;
  }

  if (data.startsWith("clr:")) {
    const parts = data.split(":");
    if (parts[1] === "no") {
      await tg.answerCallbackQuery(env, query.id, "Cancelled.");
      if (messageId) await tg.deleteMessage(env, chatId, messageId).catch(() => {});
      return;
    }
    const count = Math.min(100, Math.max(1, Number(parts[2]) || 50));
    const member = query.message.chat.type === "private" ? null : await getMember(env, chatId, userId, tg.getChatMember);
    if (query.message.chat.type !== "private" && !isAdminMember(member)) {
      await tg.answerCallbackQuery(env, query.id, "These buttons are for admins only.");
      return;
    }
    await tg.answerCallbackQuery(env, query.id, "Clearing.");
    let removed = 0;
    for (let id = messageId; id > messageId - count && id > 0; id -= 1) {
      try {
        await tg.deleteMessage(env, chatId, id);
        removed += 1;
      } catch {
        /* already gone or too old */
      }
    }
    await tg.sendMessage(env, chatId, `Cleared ${removed} messages.`).catch(() => {});
    await logEvent(env, chatId, `Clear: ${removed} messages removed by ${escapeHtml(displayName(query.from || {}))}`);
    return;
  }

  if (data.startsWith("sg:")) {
    const vote = data.slice(3);
    const key = `sg:${chatId}:${messageId}`;
    let entry = null;
    try {
      entry = env.STATE ? JSON.parse((await env.STATE.get(key)) || "null") : null;
    } catch {
      entry = null;
    }
    if (!entry) {
      await tg.answerCallbackQuery(env, query.id, "This suggestion is closed.");
      return;
    }
    const user = query.from || {};
    entry.y = (entry.y || []).filter((id) => String(id) !== String(user.id));
    entry.n = (entry.n || []).filter((id) => String(id) !== String(user.id));
    if (vote === "y") entry.y.push(user.id);
    else entry.n.push(user.id);
    if (env.STATE) await env.STATE.put(key, JSON.stringify(entry), { expirationTtl: 7 * 86400 });
    await tg.answerCallbackQuery(env, query.id, vote === "y" ? "Voted yes." : "Voted no.");
    if (messageId) {
      const body = query.message.text || "Suggestion";
      const base = body.split("\n\nYes (")[0];
      await editMessageSafe(env, chatId, messageId, `${base}\n\nYes (${entry.y.length}) / No (${entry.n.length})`, {
        reply_markup: { inline_keyboard: [[{ text: `Yes (${entry.y.length})`, callback_data: "sg:y" }, { text: `No (${entry.n.length})`, callback_data: "sg:n" }]] },
      });
    }
    return;
  }

  if (data.startsWith("cap:")) {
    const userId = Number(data.slice(4));
    if (!query.from || query.from.id !== userId) {
      await tg.answerCallbackQuery(env, query.id, "This button is not for you.");
      return;
    }
    try {
      await tg.unrestrictChatMember(env, chatId, userId);
    } catch {
      /* nothing to do */
    }
    if (env.STATE) await env.STATE.delete(`cap:${chatId}:${userId}`).catch(() => {});
    await tg.answerCallbackQuery(env, query.id, "Thanks, you are in.");
    if (messageId) await tg.deleteMessage(env, chatId, messageId).catch(() => {});
    return;
  }

  if (data === "menu:close") {
    await tg.answerCallbackQuery(env, query.id);
    if (messageId) await tg.deleteMessage(env, chatId, messageId).catch(() => {});
    return;
  }

  const isGroupChat = query.message.chat.type === "group" || query.message.chat.type === "supergroup";
  const member = isGroupChat ? await getMember(env, chatId, userId, tg.getChatMember) : null;
  // In a private chat the only person who can press these buttons is the one
  // talking to the bot, so treat them as the owner instead of looking for an
  // administrator status that does not exist there.
  const admin = !isGroupChat || isAdminMember(member);

  if (data === "menu:help") {
    await tg.answerCallbackQuery(env, query.id);
    if (messageId) {
      await editMessageSafe(env, chatId, messageId, HELP_TEXT, {
        reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "menu:home" }]] },
      });
    }
    return;
  }

  if (data.startsWith("menu:")) {
    const view = data.slice(5);
    if (!admin) {
      await tg.answerCallbackQuery(env, query.id, "These buttons are for admins only.");
      return;
    }
    const settings = await getSettings(env, chatId);
    await tg.answerCallbackQuery(env, query.id);
    if (messageId) {
      await editMessageSafe(env, chatId, messageId, menuText(view, settings), {
        parse_mode: "HTML",
        reply_markup: { inline_keyboard: menuKeyboard(view, settings) },
      });
    }
    return;
  }

  if (!admin) {
    await tg.answerCallbackQuery(env, query.id, "These buttons are for admins only.");
    return;
  }

  const section = data.slice(4);
  const settings = await getSettings(env, chatId);
  const current = settings[section] && settings[section].enabled;
  await saveSettings(env, chatId, { [section]: { enabled: !current } });
  const next = await getSettings(env, chatId);

  await tg.answerCallbackQuery(env, query.id, next[section].enabled ? "On" : "Off");
  if (messageId) {
    await editMessageSafe(env, chatId, messageId, menuText("settings", next), {
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: menuKeyboard("settings", next) },
    });
  }
  }
