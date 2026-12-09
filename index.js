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
import { csvFailedNote, csvWorkingNote } from "./owner-note.js";
import { flushStats, noteStats, statsCardRun, statsCsv } from "./stats.js";
import { AllProvidersFailed, CHAIN, EDGE_VOICES, configuredProviders, describeAttempts, edgeSynthesize, providerReport, runChat, transcribeAudio, synthesize, ttsAvailable } from "./providers.js";
import {
  DEFAULT_SETTINGS,
  addStrike,
  appendLog,
  clearStrikes,
  getMember,
  getSettings,
  getStrikeList,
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
import { ask, makeCreative, makeJoke, makeQuiz, summarize, translate } from "./ai.js";
import { LANGS, aiLanguageLine, isLang, langKeyboard, langMeta, langName, langOf, t } from "./i18n.js";
import { scrambleWords } from "./i18n-content.js";
import { quizQuestions, wyrPairs } from "./i18n-games.js";
import { invalidateChatLang } from "./localize.js";
import { TOOL_WORDS, runTool } from "./toolkit.js";
import { handleI18nGen } from "./i18n-gen.js";
import { ownerKeyOk, simEnabled } from "./owner.js";
import { cacheBegin, cacheStats, cacheTable, cached } from "./cache.js";
import { TOOL2_WORDS, runTool2 } from "./toolkit-media.js";
import { TOOL3_WORDS, runTool3 } from "./toolkit-ai.js";
import { BOT_UA, DIAG_MODELS, DIAG_PROMPT, DIAG_PROMPT_FULL, MIME_JPEG } from "./providers.js";
import { FLAGS, LOGOS, g, mathProblem, maskWord, pick, words } from "./games2.js";
import { dmsToDeg, pdfToText, readExif } from "./extract.js";
import { PDF_ANSWER_PROMPT } from "./prompts.js";
import { tt } from "./i18n-tools.js";
import { voiceClip, voiceClipCount } from "./voice.js";
import { WRITE_TASKS } from "./writing.js";
import { feedbackNote } from "./owner-note.js";
import * as uno from "./uno.js";
import * as mafia from "./mafia.js";
import * as akinator from "./akinator.js";
import { fetchFeed, pickNewVideos, resolveChannel } from "./feeds.js";
import { classifyMessage, allowCheck, verdictReason } from "./safety.js";
import { indexAdd, kvList, kvListFresh } from "./kvindex.js";

// Writing helpers: one prompt per command, answered in the chat language.
// One feedback message per chat per ten minutes, in memory only: no KV write.
const feedbackSeen = new Map();

const TEXT_TASKS = {
  summarize: "Summarize the text below in three to six short bullet points. Keep the language of the text.",
  rewrite: "Rewrite the text below so it reads clearly and naturally. Keep the meaning and give only the rewritten text.",
  grammar: "Fix the spelling and grammar of the text below. Give only the corrected text.",
  caption: "Write three short social media captions for the topic below, one line each, with fitting emoji.",
  hashtags: "Give ten relevant hashtags for the topic below on one line, separated by spaces.",
  email: "Write a clear, polite email from the request below. Put the subject line first.",
  prompt: "Improve the AI prompt below so it gets a sharper result. Give only the improved prompt.",
};

// The AI writing commands live in writing.js, where their prompts are not copy.
Object.assign(TEXT_TASKS, WRITE_TASKS);

// --- message style -----------------------------------------------------------
// One look for the messages people see most: a bold title line with a single
// emoji, one thin rule under it, one emoji per line after that, and a blank line
// between sections. The emoji sit in front of lines the phrase table already
// translates: the localizer peels a leading emoji and puts it back, so every
// language keeps its own words and gains the same shape.
const STYLE_RULE = "──────────";
const styleTitle = (emoji, text) => `${emoji} <b>${text}</b>`;

const EMOJI = {
  bot: "🤖", members: "👥", mod: "🛡", group: "⚙️", write: "✍️", write2: "📝", tools: "🧰", focus: "⏱",
  info: "📰", voice: "🎙", games: "🎮", files: "📄", extras: "✨", tell: "💬", invites: "🔗",
  cards: "🃏", ggames: "🎲", level: "📊", progress: "📈", togo: "⚡", rank: "🏅", wallet: "🪙",
  players: "👥",
  money: "💰", place: "🏆", wait: "⏳", gift: "🎁", join: "▶️", mafia: "🎭", warn: "⚠️", role: "🎖",
};
// Puts one marker in front of a line. The marker sits outside the phrase table so the
// line itself stays the exact string the translations are keyed on.
const deco = (marker, line) => `${marker} ${line}`;
// Names and game names stay unmarked: the marker would make a line the audit
// cannot match against the phrase table in a language that keeps the word.
const boldTitle = (text) => `<b>${text}</b>`;

const HELP_TEXT = [
  styleTitle("🤖", "Astraea"),
  STYLE_RULE,
  deco(EMOJI.members, "Members: help · rules · report · rank · balance · daily · work · summary 20 · transcribe (reply to a voice note) · note <name> · afk · notify on"),
  "",
  deco(EMOJI.mod, "Moderation: ban · unban · kick · mute 1h reason · unmute · mutes · bans · warn <id> reason · warns · resetwarns · warn expiry 7 · purge user 10 (reply) · promote <id> [title] · demote <id> · reply <msg id> text"),
  "",
  deco(EMOJI.group, "Group: settings · welcome · setwelcome · antilink · antispam · anticaps · antiforward · servicemsgs · captcha · slowmode · lock · unlock · setrules · rulesgate"),
  "",
  deco(EMOJI.bot, "AI and feeds: ask · translate · summary · ai on/off · aimod on/off · digest on/off · feed add @handle · feed broadcast on/off"),
  "",
  deco(EMOJI.write, "Writing (reply to a message or type the text after the command): summarize · rewrite · grammar · caption <topic> · hashtags <topic> · email <what you need> · prompt <your prompt>"),
  "",
  deco(EMOJI.write2, "Writing more: essay <topic> · story <topic> · poem <topic> · roast <name> · dream <text> · code <task> · debug <code> · explain <code> · regex <what> · cite <claim> · flashcard <text> · book <title> · idiom <phrase> · calories <food> · linux <task> · persona <who> <text> · interview <role>"),
  "",
  deco(EMOJI.tools, "Tools: json · base64 [decode] <text> · pass 20 · color #ff8800 · calc 2^10+1 · convert 10 km mi · convert 100 usd egp · timezone Cairo · qr <text> · define <word> · synonym <word> · wiki <topic> · fact · quote · ip 8.8.8.8 · rdap example.com · ping · status"),
  "",
  deco(EMOJI.focus, "Focus: todo · todo add buy milk · todo done 1 · todo del 2 · timer 10m · pomodoro"),
  "",
  deco(EMOJI.info, "Info: news [topic] · stock AAPL · recipe chicken · lyrics Artist - Title · steam · quake · holiday EG · sun Cairo, Egypt · distance Cairo, Egypt to Alexandria, Egypt · map Eiffel Tower · arxiv attention · periodic Fe · ebook pride and prejudice · github telegram bot · graph x^2-3x"),
  "",
  deco(EMOJI.voice, "Voice: tts on/off · tts auto on/off · tts voice cora · say <text> · voice reply on/off · voice every 09:00 <text>"),
  "",
  deco(EMOJI.games, "Games: flag · logo · mathduel · hangman · wordchain"),
  "",
  deco(EMOJI.files, "Files: pdf_chat (reply to a PDF) · exif (reply to a photo) · burn (text that deletes itself) · fake_id · tempmail check"),
  "",
  deco(EMOJI.extras, "Extras: filter add trigger | reply · role add 5 Regular · note save name | text · raid threshold 20 · dashboard · settings export"),
  "",
  deco(EMOJI.tell, "Tell the admin: feedback <your message>"),
  "",
  deco(EMOJI.invites, "Invites and admin: referral · fsub @channel · export_users"),
  "",
  deco(EMOJI.cards, "Cards: uno (then Join, Start, My hand) · uno play 3 · uno play 3 red · uno draw · uno stop"),
  "",
  deco(EMOJI.ggames, "Group games: mafia (then Join, Start, My role) · mafia stop · akinator (then Yes, No, Maybe) · akinator stop"),
].join("\n");

const WELCOME_PLACEHOLDERS = "{name}, {chat}, {id}, {count}";

// Every line a person reads comes from i18n.js, in the chat's own language.
function startText(lang) {
  return ["<b>Astraea</b>", t(lang, "start.tagline"), t(lang, "start.pick")].join("\n");
}

async function chatLang(env, chatId) {
  const settings = await getSettings(env, chatId).catch(() => null);
  return langOf(settings);
}

function mainKeyboard(lang) {
  return [
    [
      { text: `⚙️ ${t(lang, "btn.settings")}`, callback_data: "menu:settings" },
      { text: `🛡 ${t(lang, "btn.moderation")}`, callback_data: "menu:moderation" },
    ],
    [
      { text: `🤖 ${t(lang, "btn.ai")}`, callback_data: "menu:ai" },
      { text: `🎮 ${t(lang, "btn.games")}`, callback_data: "menu:games" },
    ],
    [
      { text: `❓ ${t(lang, "btn.help")}`, callback_data: "menu:help" },
      { text: `✖️ ${t(lang, "btn.close")}`, callback_data: "menu:close" },
    ],
    [{ text: `🌍 ${t(lang, "lang.choose")}`, callback_data: "lang:pick" }],
  ];
}

function menuText(view, settings) {
  const lang = langOf(settings);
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
  if (view === "stats") return "Group numbers, one tap away.";
  if (view === "help") {
    return `${HELP_TEXT}\n\nAdmins: quiz add question | correct | wrong | wrong fills the question bank.`;
  }
  if (view === "games") return `🎮 ${t(lang, "menu.games_title")}`;
  return startText(lang);
}

function menuKeyboard(view, settings, admin = true) {
  const lang = langOf(settings);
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
      [{ text: `↩️ ${t(lang, "btn.back")}`, callback_data: "menu:home" }],
    ];
  }
  if (view === "moderation") {
    return [
      [
        { text: `${settings.antilink.enabled ? "✅" : "❌"} Anti-link`, callback_data: "set:antilink" },
        { text: `${settings.antispam.enabled ? "✅" : "❌"} Anti-spam`, callback_data: "set:antispam" },
      ],
      [{ text: `↩️ ${t(lang, "btn.back")}`, callback_data: "menu:home" }],
    ];
  }
  if (view === "ai") {
    return [
      [{ text: `${settings.ai.enabled ? "✅" : "❌"} AI replies`, callback_data: "set:ai" }],
      [{ text: `↩️ ${t(lang, "btn.back")}`, callback_data: "menu:home" }],
    ];
  }
  if (view === "games") {
    return gamesKeyboard(lang);
  }
  if (view === "stats") {
    return [
      [{ text: "Post stats", callback_data: "st:post" }],
      [{ text: `↩️ ${t(lang, "btn.back")}`, callback_data: "menu:home" }],
    ];
  }
  if (view === "help") {
    return [[{ text: `↩️ ${t(lang, "btn.back")}`, callback_data: "menu:home" }]];
  }
  return admin ? mainKeyboard(lang) : memberMenuKeyboard(lang);
}

function memberMenuKeyboard(lang = "en") {
  return [
    [{ text: `🎮 ${t(lang, "btn.games")}`, callback_data: "menu:games" }],
    [
      { text: t(lang, "btn.help"), callback_data: "menu:help" },
      { text: t(lang, "btn.close"), callback_data: "menu:close" },
    ],
    [{ text: `🌍 ${t(lang, "lang.choose")}`, callback_data: "lang:pick" }],
  ];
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
    ctxRef = ctx || null;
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

    if (request.method === "GET" && url.pathname === "/tts-check") {
      // Owner-only probe: proves the Workers AI voice route and, when a chat id
      // is given, what the Bot API answered when the audio was posted.
      if (!ownerKeyOk(env, request)) return html("not found", 404);
      const text = (url.searchParams.get("text") || "Astraea here. The voice route works.").slice(0, 300);
      const out = { ok: false, tts_bound: ttsAvailable(env) };
      if (url.searchParams.get("raw") === "1") {
        // Diagnostic: what each voice model actually answers.
        const only = url.searchParams.get("model");
        const models = only ? [only] : ["@cf/myshell-ai/melotts", "@cf/deepgram/aura-1"];
        const results = [];
        for (const model of models) {
          try {
            // Image models take the prompt alone; the voice models take the rest.
            const payload = /flux|stable-diffusion|sdxl/i.test(model) ? { prompt: text } : { prompt: text, text, lang: "en" };
            const answer = await env.AI.run(model, payload);
            const audio = answer && (answer.audio || (answer.result && answer.result.audio));
            results.push({
              model,
              ok: true,
              type: typeof answer,
              keys: answer && typeof answer === "object" ? Object.keys(answer) : null,
              audio_type: typeof audio,
              audio_length: typeof audio === "string" ? audio.length : null,
              sample: typeof audio === "string" ? audio.slice(0, 32) : JSON.stringify(answer).slice(0, 200),
            });
          } catch (err) {
            results.push({ model, ok: false, error: String((err && err.message) || err).slice(0, 300) });
          }
        }
        return new Response(JSON.stringify({ results }, null, 2), { headers: { "content-type": "application/json" } });
      }
      const wantedClip = url.searchParams.get("clip");
      if (wantedClip) {
        // Pre-rendered clip probe: prove the KV bundle serves, and with a chat
        // id that Telegram actually plays the bytes.
        const clipLang = wantedClip === "1" ? "en" : wantedClip;
        const clip = await voiceClip(env, clipLang, url.searchParams.get("text") || "");
        if (!clip) {
          return json({ ok: false, path: "clip", lang: clipLang, found: false, clips_in_pack: voiceClipCount(clipLang) }, 404);
        }
        let target = url.searchParams.get("chat_id") || "";
        if (target === "last") {
          const known = await kvList(env, "chat:");
          target = known.length ? known[known.length - 1].slice("chat:".length) : "";
        }
        if (!target) {
          return new Response(clip.bytes, {
            headers: { "content-type": "audio/ogg", "x-voice-path": "clip", "x-voice-lang": clipLang, "x-voice-hash": clip.hash },
          });
        }
        try {
          const sent = await tg.sendVoice(env, target, clip.bytes, {
            filename: "astraea.ogg",
            mimeType: "audio/ogg",
            caption: url.searchParams.get("caption") || undefined,
          });
          return json({
            ok: true,
            path: "clip",
            lang: clipLang,
            hash: clip.hash,
            bytes: clip.bytes.length,
            sent_to: target,
            message_id: sent && sent.message_id,
            duration: sent && sent.voice && sent.voice.duration,
          });
        } catch (err) {
          return json(
            {
              ok: false,
              path: "clip",
              lang: clipLang,
              hash: clip.hash,
              bytes: clip.bytes.length,
              sent_to: target,
              error: String((err && err.body) || (err && err.message) || "").slice(0, 300),
            },
            502,
          );
        }
      }
      try {
        const speaker = url.searchParams.get("speaker") || undefined;
        const engine = url.searchParams.get("engine") || "";
        const wantedLang = url.searchParams.get("lang") || "en";
        const wantedVoice = url.searchParams.get("voice") || EDGE_VOICES[wantedLang] || EDGE_VOICES.en;
        const audio =
          engine === "edge"
            ? await edgeSynthesize({ text, voice: wantedVoice })
            : await synthesize(env, {
                text,
                speaker,
                lang: wantedLang,
                format: url.searchParams.get("format") === "voice" ? "voice" : "audio",
              });
        if (url.searchParams.get("download") === "1") {
          return new Response(audio.bytes, { headers: { "content-type": audio.mimeType, "x-tts-model": audio.model } });
        }
        out.ok = true;
        out.model = audio.model;
        out.bytes = audio.bytes.length;
        out.mime = audio.mimeType;
        let chatId = url.searchParams.get("chat_id");
        if (chatId === "last") {
          const known = await kvList(env, "chat:");
          chatId = known.length ? known[known.length - 1].slice("chat:".length) : null;
          out.chat_source = "last known chat";
        }
        if (chatId) {
          try {
            const sent = await tg.sendVoice(env, chatId, audio.bytes, { filename: "astraea.mp3", mimeType: "audio/mpeg", caption: text });
            out.sent = {
              method: "sendVoice",
              ok: true,
              message_id: sent && sent.message_id,
              duration: sent && sent.voice && sent.voice.duration,
              file_id: sent && sent.voice && sent.voice.file_id,
            };
          } catch (err) {
            const voiceError = String((err && err.body) || (err && err.message) || "").slice(0, 200);
            try {
              const sent = await tg.sendAudio(env, chatId, audio.bytes, {
                filename: "astraea.mp3",
                mimeType: "audio/mpeg",
                title: "Astraea",
                caption: text,
              });
              out.sent = { method: "sendAudio", ok: true, message_id: sent && sent.message_id, duration: sent && sent.audio && sent.audio.duration, voice_error: voiceError };
            } catch (err2) {
              out.sent = {
                method: "none",
                ok: false,
                voice_error: voiceError,
                audio_error: String((err2 && err2.body) || (err2 && err2.message) || "").slice(0, 200),
              };
            }
          }
        }
      } catch (err) {
        out.error = String((err && err.message) || err).slice(0, 900);
      }
      return new Response(JSON.stringify(out, null, 2), { headers: { "content-type": "application/json" } });
    }

    if (request.method === "POST" && url.pathname === "/i18n-gen") return handleI18nGen(request, env);

    if (request.method === "GET" && url.pathname === "/diag") {
      // Owner-only: what the AI chain looks like right now, which rung has
      // answered, and what the cache is doing. Counters are per isolate, so a
      // fresh isolate shows zeros; the durable record is the ai.answered log.
      if (!ownerKeyOk(env, request)) return html("not found", 404);
      if (url.searchParams.get("pdf")) {
        const target = String(url.searchParams.get("pdf"));
        try {
          const res = await fetch(target);
          const bytes = new Uint8Array(await res.arrayBuffer());
          const text = await pdfToText(bytes);
          return new Response(JSON.stringify({ status: res.status, bytes: bytes.length, chars: text.length, head: text.slice(0, 300) }, null, 2), { headers: { "content-type": "application/json" } });
        } catch (err) {
          return new Response(JSON.stringify({ error: String((err && err.message) || err).slice(0, 200) }), { headers: { "content-type": "application/json" } });
        }
      }
      if (url.searchParams.get("tmp") === "1") {
        const UA = BOT_UA;
        const out = {};
        try {
          const res = await fetch("https://api.guerrillamail.com/ajax.php?f=get_email_address&lang=en", { headers: { accept: "application/json", "user-agent": UA } });
          out.guerrilla = { status: res.status, body: (await res.text()).slice(0, 200) };
        } catch (err) {
          out.guerrilla = { error: String((err && err.message) || err).slice(0, 200) };
        }
        return new Response(JSON.stringify(out, null, 2), { headers: { "content-type": "application/json" } });
      }
      if (url.searchParams.get("ai") === "3") {
        const ai3 = await import("./toolkit-ai.js");
        const { runTool3 } = ai3;
        const out = await runTool3("imagine", DIAG_PROMPT_FULL, { lang: "en", env, chatId: 1 }).catch((err) => ({ error: String((err && err.message) || err) }));
        return new Response(JSON.stringify({ ok: !!out, keys: Object.keys(out || {}), bytes: out && out.photoBytes ? out.photoBytes.length : 0, text: out && out.text, error: out && out.error, drawError: ai3.lastDrawError }, null, 2), { headers: { "content-type": "application/json" } });
      }
      if (url.searchParams.get("ai") === "2") {
        const probe = {};
        try {
          const res = await fetch("https://image.pollinations.ai/prompt/a%20red%20apple?width=512&height=512&nologo=true&seed=7", { headers: { "user-agent": "Mozilla/5.0 (compatible; AstraeaBot/1.0)" } });
          const bytes = new Uint8Array(await res.arrayBuffer());
          probe.pollinations = { status: res.status, type: res.headers.get("content-type"), size: bytes.length, head: Array.from(bytes.slice(0, 4)) };
        } catch (err) {
          probe.pollinations = { error: String((err && err.message) || err).slice(0, 200) };
        }
        return new Response(JSON.stringify(probe, null, 2), { headers: { "content-type": "application/json" } });
      }
      if (url.searchParams.get("ai") === "1") {
        // Owner-only probe: what the Workers AI binding actually answers.
        const probe = {};
        for (const model of DIAG_MODELS) {
          try {
            const out = await env.AI.run(model, { prompt: DIAG_PROMPT, steps: 4 });
            probe[model] = { ok: true, keys: Object.keys(out || {}), type: typeof (out && out.image) };
          } catch (err) {
            probe[model] = { ok: false, error: String((err && err.message) || err).slice(0, 300) };
          }
        }
        return new Response(JSON.stringify(probe, null, 2), { headers: { "content-type": "application/json" } });
      }
      const body = {
        chain: CHAIN,
        configured: typeof configuredProviders === "function" ? configuredProviders(env) : null,
        answered: providerReport(),
        cache: cacheStats(),
        cachePolicy: cacheTable(),
      };
      return new Response(JSON.stringify(body, null, 2), { headers: { "content-type": "application/json" } });
    }

    if (request.method === "GET" && url.pathname === "/sim") {
      // Staging only: run one command through the real handlers and report what
      // Telegram answered. Production leaves SIM_ENABLED unset, so this is a 404
      // there and nobody can drive the bot through a URL.
      if (!simEnabled(env)) return html("not found", 404);
      if (!ownerKeyOk(env, request)) return html("not found", 404);
      let chatId = url.searchParams.get("chat") || "last";
      if (chatId === "last") {
        const known = await kvList(env, "chat:");
        chatId = known.length ? known[known.length - 1].slice("chat:".length) : "";
      }
      const text = String(url.searchParams.get("cmd") || "quiz").slice(0, 200);
      const callbackData = url.searchParams.get("cb") ? String(url.searchParams.get("cb")).slice(0, 64) : "";
      const dry = url.searchParams.get("dry") === "1";
      const from = String(url.searchParams.get("as") || chatId);
      const isGroupChat = String(chatId).startsWith("-");
      const messageId = Number(url.searchParams.get("mid")) || Math.floor(Math.random() * 1000000);
      const chat = { id: Number(chatId) || chatId, type: isGroupChat ? "supergroup" : "private", title: "Sim" };
      const sender = { id: Number(from) || from, is_bot: false, first_name: "Owner" };
      const update = callbackData
        ? {
            update_id: Math.floor(Math.random() * 1000000000),
            callback_query: {
              id: "sim-callback",
              from: sender,
              data: callbackData,
              message: { message_id: messageId, date: Math.floor(Date.now() / 1000), chat, text: "" },
            },
          }
        : {
            update_id: Math.floor(Math.random() * 1000000000),
            message: {
              message_id: messageId,
              date: Math.floor(Date.now() / 1000),
              chat,
              from: sender,
              text,
            },
          };
      // dry=1 keeps the answer out of the real chat: outgoing Telegram calls are
      // recorded and answered locally, so the deployed bot can be inspected
      // without pinging anyone.
      const captured = [];
      const liveFetch = globalThis.fetch;
      if (dry) {
        globalThis.fetch = async (input, init) => {
          const target = typeof input === "string" ? input : input.url;
          const method = String(target).split("/").pop();
          let payload = {};
          try {
            payload = JSON.parse((init && init.body) || "{}");
          } catch {
            payload = {};
          }
          if (/^(sendMessage|editMessageText|sendPhoto|sendVoice|sendAudio|sendDocument|answerCallbackQuery)$/.test(method)) {
            captured.push({
              method,
              text: payload.text || payload.caption || "",
              toast: method === "answerCallbackQuery" ? payload.text || "" : undefined,
              buttons: payload.reply_markup ? payload.reply_markup.inline_keyboard : null,
            });
            const result = method === "answerCallbackQuery" ? true : { message_id: captured.length, chat: { id: payload.chat_id }, date: 0 };
            return new Response(JSON.stringify({ ok: true, result }), { headers: { "content-type": "application/json" } });
          }
          return liveFetch(input, init);
        };
      }
      try {
        await handleUpdate(update, env);
        return new Response(JSON.stringify({ ok: true, chat: chatId, cmd: callbackData ? `cb:${callbackData}` : text, messages: captured }, null, 2), {
          headers: { "content-type": "application/json" },
        });
      } catch (err) {
        return new Response(
          JSON.stringify(
            { ok: false, chat: chatId, cmd: callbackData ? `cb:${callbackData}` : text, error: String((err && (err.body || err.message)) || err).slice(0, 300) },
            null,
            2
          ),
          { headers: { "content-type": "application/json" } }
        );
      } finally {
        if (dry) globalThis.fetch = liveFetch;
      }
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
    ctxRef = ctx || null;
    ctx.waitUntil(
      (async () => {
        await runCaptchaSweep(env).catch(() => {});
        await runSchedules(env).catch(() => {});
        await runDailyQuizzes(env).catch(() => {});
        await runChallenges(env).catch(() => {});
        await runWeeklyReset(env).catch(() => {});
        await runReminders(env).catch(() => {});
        await runGlobalFeed(env).catch(() => {});
        await runGroupFeeds(env).catch(() => {});
        await runDigests(env).catch(() => {});
        await runMuteSweep(env).catch(() => {});
        await runVoiceAnnouncements(env).catch(() => {});
        await flushXp(env).catch(() => {});
        await statsCardRun(env).catch(() => {});
      })()
    );
  },
};

let ctxRef = null;

// --- entry gate --------------------------------------------------------------
// One group can stand at the door: someone who is not a member of it gets one
// line telling them where to join and is served nothing else. Off unless a
// record is present, so deploying this changes nothing until someone writes it:
//
//   cfg:gate = { on: true, group: -100..., title: "...", link: "https://t.me/..." }
//
// It fails open. If the membership check throws, the person is served as usual,
// because a flaky check must never lock anyone out of the bot.
const gateMemo = { at: 0, cfg: null };

async function gateConfig(env) {
  if (Date.now() - gateMemo.at < 60000) return gateMemo.cfg;
  const stored = await storeGet(env, "cfg:gate").catch(() => null);
  gateMemo.at = Date.now();
  gateMemo.cfg = stored && stored.on && stored.group ? stored : null;
  return gateMemo.cfg;
}

const ownerMemo = { at: 0, id: "" };
async function ownerId(env) {
  if (Date.now() - ownerMemo.at < 60000) return ownerMemo.id;
  const stored = await storeGet(env, "cfg:owner").catch(() => null);
  ownerMemo.at = Date.now();
  ownerMemo.id = stored && stored.id ? String(stored.id) : "";
  return ownerMemo.id;
}

// One KV read a minute for the owner, not one per message: the gate asks this
// for every message it sees.
async function isOwnerId(env, userId) {
  if (!userId) return false;
  if (String((env && env.OWNER_CHAT) || "") === String(userId)) return true;
  return String(userId) === (await ownerId(env));
}

// True when this update must not be served.
async function entryGate(env, update) {
  const cfg = await gateConfig(env).catch(() => null);
  if (!cfg) return false;
  const chat =
    (update.message && update.message.chat) ||
    (update.callback_query && update.callback_query.message && update.callback_query.message.chat) ||
    (update.my_chat_member && update.my_chat_member.chat) ||
    null;
  if (!chat || !chat.id) return false;
  const group = String(cfg.group);
  const bare = group.replace(/^@/, "").toLowerCase();
  if (String(chat.id) === group) return false;
  if (bare && String(chat.username || "").toLowerCase() === bare) return false;
  const from = (update.message && update.message.from) || (update.callback_query && update.callback_query.from) || null;
  if (!from || from.is_bot) return false;
  if (await isOwnerId(env, from.id).catch(() => true)) return false;
  const member = await inRequiredChannel(env, cfg.group, from.id).catch(() => true);
  if (member) return false;
  if (update.callback_query) await tg.answerCallbackQuery(env, update.callback_query.id).catch(() => {});
  if (await markOnce(env, `gate:${from.id}`, 600).catch(() => true)) {
    const lang = langOf(await getSettings(env, chat.id).catch(() => ({})));
    const line = t(lang, "gate.line", { group: cfg.title || cfg.group });
    const url = cfg.link || `https://t.me/${bare}`;
    await tg.sendMessage(env, chat.id, line, {
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: [[{ text: t(lang, "gate.button"), url }]] },
    }).catch(() => {});
  }
  return true;
}

async function handleUpdate(update, env) {
  if (!update) return;
  const firstSeen = await markOnce(env, `u:${update.update_id}`);
  if (!firstSeen) return;
  if (await entryGate(env, update).catch(() => false)) return;

  if (update.my_chat_member) return handleMyChatMember(update.my_chat_member, env);
  if (update.callback_query) {
    if (update.callback_query.message && update.callback_query.message.chat) {
      await rememberChat(env, update.callback_query.message.chat).catch(() => {});
    }
    return handleCallback(update.callback_query, env);
  }
  if (update.message) {
    await rememberChat(env, update.message.chat).catch(() => {});
    return handleMessage(update.message, env);
  }
}

async function handleMyChatMember(update, env) {
  const chat = update.chat;
  const status = update.new_chat_member && update.new_chat_member.status;
  if (!chat || !chat.id) return;
  if (status === "kicked" || status === "left") {
    await forgetChat(env, chat.id).catch(() => {});
    return;
  }
  await rememberChat(env, chat).catch(() => {});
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

  // An AFK member who speaks is back: clear the note before anything else.
  if (isGroup && from.id && !from.is_bot) {
    await clearAfkIfBack(env, chatId, from.id).catch(() => {});
  }

  if (Array.isArray(message.new_chat_members) && message.new_chat_members.length) {
    for (const member of message.new_chat_members) {
      if (member.is_bot) continue;
      await logEvent(env, chatId, `Join: ${escapeHtml(displayName(member))}`).catch(() => {});
    }
    return onJoin(message, env);
  }

  if (message.left_chat_member) {
    await logEvent(env, chatId, `Leave: ${escapeHtml(displayName(message.left_chat_member))}`).catch(() => {});
    await dropServiceMessage(message, env).catch(() => {});
    return;
  }

  if (message.pinned_message) {
    await dropServiceMessage(message, env).catch(() => {});
    return;
  }

  const text = typeof message.text === "string" ? message.text : typeof message.caption === "string" ? message.caption : "";

  // Count what the bot sees. The counters live in memory and are flushed right
  // after counting, which costs a read at most every few minutes and a write
  // only when the stored day is older than that.
  {
    const parsedForStats = parseCommand(text);
    const counted = noteStats(env, message, parsedForStats ? parsedForStats.name : "")
      .then(() => flushStats(env))
      .catch(() => {});
    if (ctxRef) ctxRef.waitUntil(counted);
  }

  // A voice note aimed at Astraea gets heard, then answered in kind.
  if ((message.voice || message.audio || message.video_note) && from.id && !from.is_bot) {
    if (await handleVoiceNote(message, env, isGroup)) return;
  }

  if (text.startsWith("/") || parseCommand(text)) {
    // A word that is also a command name is still a fair answer while a
    // scramble is waiting for exactly that word, so the game claims it before
    // the command path sees it. Nothing else changes: any other command typed
    // during a round is dispatched as usual, and this costs one read only when
    // the message already looked like a command.
    if (await checkGuess(env, chatId, message, text).catch(() => false)) return;
    return onCommand(message, env, text);
  }

  // A short plain message while a game is running is a move, not a question.
  if (text && from.id && !from.is_bot && (await games2Live(message, env, text))) return;

  if (isGroup && from.id && !from.is_bot) {
    const gate = (await getSettings(env, chatId)).fsub;
    if (gate && gate.channel && !(await inRequiredChannel(env, gate.channel, from.id))) {
      const member = await getMember(env, chatId, from.id, tg.getChatMember);
      if (!isAdminMember(member)) {
        await tg.deleteMessage(env, chatId, message.message_id).catch(() => {});
        if (await markOnce(env, `fs:${chatId}:${from.id}`, 60)) {
          await tg.sendMessage(env, chatId, `${escapeHtml(displayName(from))}, join ${escapeHtml(gate.channel)} first, then you can write here.`, { parse_mode: "HTML" }).catch(() => {});
        }
        return;
      }
    }
  }

  if (isGroup) {
    const violated = await moderate(message, env);
    if (violated) return;
  }

  if (text && !text.startsWith("/")) {
    if (await checkGuessNumber(env, chatId, message).catch(() => false)) return;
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
      id: message.message_id,
      userId: from.id,
      name: displayName(from),
      text: text.slice(0, 600),
    });
    await maybeAfkNotice(message, env, text).catch(() => {});
  }

  if (isGroup && text) {
    await maybeFilterReply(message, env, text).catch(() => false);
  }

  if (isGroup) {
    await maybeAnswerMention(message, env, text);
  }
}

// --- welcome -----------------------------------------------------------------

async function onJoin(message, env) {
  const chat = message.chat;
  const settings = await getSettings(env, chat.id);
  // Anti-raid runs before anything else: a mass join must lock the group
  // even when the welcome message is switched off.
  const raid = await noteJoinForRaid(env, chat, settings).catch(() => null);
  if (raid && raid.locked) return;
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
        await indexAdd(env, `cap:${chat.id}:${member.id}`);
      } catch {
        /* captcha needs restrict rights; skip quietly when missing */
      }
    }
    const lang = langOf(settings);
    const who = `<a href="tg://user?id=${member.id}">${escapeHtml(displayName(member))}</a>`;
    const captchaOn = Boolean(settings.captcha && settings.captcha.enabled);
    const gate = Boolean(settings.rules && settings.rules.gate && settings.rules.text);
    const bits = [];
    if (member.username) bits.push(`@${escapeHtml(member.username)}`);
    bits.push(t(lang, "welcome.meta", { id: `<code>${member.id}</code>`, count: count || "?" }));
    const lines = [t(lang, "welcome.line", { mention: who }), bits.join(" · ")];
    if (gate) lines.push(`<b>Rules:</b> ${escapeHtml(settings.rules.text).slice(0, 300)}`);
    if (captchaOn) lines.push(t(lang, "welcome.tap"));
    const text = lines.join("\n");
    const replyMarkup = captchaOn
      ? { inline_keyboard: [[{ text: gate ? "I have read the rules" : "Tap to join", callback_data: `cap:${member.id}` }]] }
      : null;

    // His newest profile photo goes with the welcome. No photo, no problem.
    const photo = await tg.newestProfilePhoto(env, member.id);
    let sent = null;
    if (photo) {
      sent = await tg
        .sendPhoto(env, chat.id, photo, { caption: text, replyTo: message.message_id, replyMarkup })
        .catch(() => null);
    }
    if (!sent) {
      await tg
        .sendMessage(env, chat.id, text, {
          parse_mode: "HTML",
          reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
          ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
        })
        .catch((err) => console.error("welcome failed", err && err.message));
    }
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

  if (settings.antiforward && settings.antiforward.enabled !== false && (message.forward_origin || message.forward_from_chat)) {
    await tg.deleteMessage(env, chatId, message.message_id).catch(() => {});
    const guard = `fwd:${chatId}:${from.id}`;
    if (!(await storeGet(env, guard))) {
      await storePut(env, guard, { at: Date.now() }, 600);
      await tg
        .sendMessage(env, chatId, `${mention(from)} no forwarding from channels here. Copy the part you liked instead.`, {
          parse_mode: "HTML",
        })
        .catch(() => {});
    }
    return true;
  }

  if (settings.antilink.enabled) {
    const links = extractLinks(message);
    const blocked = links.filter((link) => !isAllowedHost(link, settings.antilink.allowDomains));
    if (blocked.length) reason = `Links are not allowed here (${escapeHtml(blocked[0].slice(0, 60))})`;
  }

  if (!reason && settings.antispam.enabled) {
    const banned = findBannedWord(text, settings.antispam.bannedWords);
    if (banned) reason = `Banned word: ${escapeHtml(banned)}`;
    if (!reason && settings.antispam.blockForwards && message.forward_origin && !(settings.antiforward && settings.antiforward.enabled === false)) {
      reason = "Forwarding from channels is not allowed";
    }
    if (!reason) {
      const hits = noteMessageForFlood(chatId, from.id, settings.antispam.floodSeconds);
      if (hits > Number(settings.antispam.floodMessages)) {
        reason = `Too many messages too fast (${hits} in ${settings.antispam.floodSeconds}s)`;
      }
    }
  }

  if (!reason && settings.anticaps && settings.anticaps.enabled && isMostlyCaps(text, settings.anticaps)) {
    await tg.deleteMessage(env, chatId, message.message_id).catch(() => {});
    await tg
      .sendMessage(env, chatId, `${mention(from)} Please do not write in capitals, I can hear you from here.`, { parse_mode: "HTML" })
      .catch(() => {});
    return true;
  }

  // Fast rules found nothing. When anti-spam is on, ask the model for a
  // second opinion on messages long enough to carry an ad or an insult.
  if (!reason && settings.antispam.enabled && settings.antispam.ai !== false && text.trim().length >= 12) {
    const verdict = await aiVerdict(env, chatId, text);
    if (verdict && verdict !== "clean") reason = verdictReason(verdict);
  }

  if (!reason) return false;
  await applyStrike(message, env, settings, reason);
  return true;
}

async function applyStrike(message, env, settings, reason) {
  const chatId = message.chat.id;
  const user = message.from;

  await tg.deleteMessage(env, chatId, message.message_id).catch(() => warnRights(env, chatId));

  const strikes = await addStrike(env, chatId, user.id, reason, Number(settings.escalation.expireDays) || 0);
  const decision = escalationFor(strikes, settings.escalation);

  if (decision.action === "mute") {
    const minutes = Number(settings.escalation.muteMinutes) || 60;
    const until = Math.floor(Date.now() / 1000) + minutes * 60;
    await tg.restrictChatMember(env, chatId, user.id, null, until).catch(() => warnRights(env, chatId));
  } else if (decision.action === "ban") {
    await tg.banChatMember(env, chatId, user.id).catch(() => warnRights(env, chatId));
    await storePut(env, `ban:${chatId}:${user.id}`, { at: Date.now(), reason: String(reason || "").slice(0, 120), name: displayName(user) });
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
        .sendMessage(env, chatId, `${t(await chatLang(env, chatId), "err.ai")}${diag}`)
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
    ask(env, { question, entries, preferred: settings.ai.provider, lang: langOf(settings) })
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
  "promote", "demote",
]);
const NAKED_WORDS = new Set([
  "start", "help", "id", "settings", "welcome", "antilink", "antispam", "words", "stats",
  "rules", "report", "ai", "leaderboard", "lock", "unlock", "ticket", "rank", "rep",
  "daily", "balance", "wallet", "top", "ttt", "rps", "trivia", "truth", "dare", "meme",
  "joke", "userinfo", "whois", "serverinfo", "groupinfo", "resetbal", "work",
  "notes", "transcribe", "summary", "mutes", "bans", "dashboard",
  "coin", "flip", "ball", "wyr", "guess", "scramble", "lang", "language",
]);
const OPTIONAL_WORDS = new Set([
  "ship", "pay", "weather", "crypto", "shorten", "short", "give", "shop", "buy",
  "feed", "anticaps", "raid", "digest", "voice", "aimod",
  "afk", "notify", "tts", "antiforward", "servicemsgs", "rulesgate", "settings", "captcha",
  "dice",
  // Tools and writing helpers. Bare words work like every other command; the
  // slash form always works.
  "json", "base64", "pass", "color", "calc", "convert", "timezone", "qr",
  "define", "synonym", "wiki", "fact", "quote", "ip", "rdap", "ping", "status",
  "todo", "timer", "pomodoro",
  "summarize", "rewrite", "grammar", "caption", "hashtags", "prompt", "email", "feedback",
  "essay", "story", "poem", "roast", "dream", "code", "debug", "explain", "regex",
  "cite", "flashcard", "book", "idiom", "calories", "linux", "persona", "interview",
  "news", "stock", "recipe", "lyrics", "podcast", "anime", "steam", "nasa", "quake",
  "holiday", "sun", "distance", "map", "arxiv", "periodic", "ebook", "github", "graph",
  "imagine", "vision", "ocr",
  "broadcast", "maintenance", "fsub", "referral", "export_users", "uno", "mafia", "akinator",
  "flag", "logo", "mathduel", "hangman", "wordchain",
  "pdf_chat", "exif", "burn", "fake_id", "tempmail",
]);
const FREETEXT_WORDS = new Set([
  "clear", "slowmode", "logs", "poll", "suggest", "remind",
  "ask", "translate", "setwelcome", "setrules", "allow", "unallow", "addword", "delword",
  "setflood", "setlimits", "model", "summary", "schedule",
  "filter", "role", "note", "say", "purge", "reply",
  "encrypt", "decrypt", "unshort", "imagine",
]);

function parseCommand(text) {
  const slash = text.match(/^\/([A-Za-z0-9_]+)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/);
  if (slash) return { name: slash[1].toLowerCase(), target: slash[2] || null, args: (slash[3] || "").trim() };

  const bare = text.match(/^([A-Za-z][A-Za-z0-9_]{1,})(?:\s+([\s\S]*))?$/);
  if (!bare) return null;
  const word = bare[1].toLowerCase();
  const args = (bare[2] || "").trim();
  if (MODERATION_WORDS.has(word)) {
    if (!args) return { name: word, target: null, args: "" };
    const first = args.split(/\s+/)[0];
    const ok =
      /^@[A-Za-z0-9_]{3,}$/.test(first) ||
      /^\d{4,}$/.test(first) ||
      /^\d+[mhd]$/i.test(first) ||
      /^(expiry|expire)$/i.test(first);
    return ok ? { name: word, target: null, args } : null;
  }
  if (NAKED_WORDS.has(word)) {
    if (!args) return { name: word, target: null, args: "" };
    // Some commands work bare and with arguments (summary, notes, feed...).
    if (!FREETEXT_WORDS.has(word) && !OPTIONAL_WORDS.has(word)) return null;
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

function targetFromEntities(message) {
  const entities = message.entities || message.caption_entities || [];
  for (const entity of entities) {
    if (entity.type === "text_mention" && entity.user && entity.user.id) return entity.user;
  }
  return null;
}

function targetUser(message) {
  if (message.reply_to_message && message.reply_to_message.from) return message.reply_to_message.from;
  const mention = targetFromEntities(message);
  if (mention) return mention;
  const parts = (message.text || "").trim().split(/\s+/);
  const arg = (parts[1] || "").replace(/^@/, "");
  if (/^\d{4,}$/.test(arg)) return { id: Number(arg), first_name: arg };
  return null;
}

function targetUsername(message) {
  const entities = message.entities || message.caption_entities || [];
  for (const entity of entities) {
    if (entity.type === "mention") {
      const text = String(message.text || "").slice(entity.offset + 1, entity.offset + entity.length);
      if (text) return text.toLowerCase();
    }
  }
  const parts = String(message.text || "").trim().split(/\s+/);
  const arg = (parts[1] || "").replace(/^@/, "").toLowerCase();
  return /^[a-z0-9_]{3,}$/.test(arg) && !/^\d+$/.test(arg) ? arg : "";
}

// Reply, a bare numeric id, or @username. Telegram has no "look up by
// username" call for bots, so a username is matched against the group's
// admin list and nothing else.
async function findTarget(message, env, chatId) {
  const direct = targetUser(message);
  if (direct) return direct;
  const username = targetUsername(message);
  if (!username) return null;
  try {
    const admins = await tg.getChatAdministrators(env, chatId);
    const hit = (admins || []).find(
      (entry) => entry.user && String(entry.user.username || "").toLowerCase() === username
    );
    if (hit && hit.user) return hit.user;
  } catch {
    return null;
  }
  return null;
}

async function requireAdmin(message, env) {
  const member = await getMember(env, message.chat.id, message.from.id, tg.getChatMember);
  return isAdminMember(member);
}

function replyParams(message) {
  return { reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true } };
}

// sendMessage returns one result per chunk, so anything that hangs buttons or
// state off a sent message needs the first id, not the array.
function firstMessageId(sent) {
  if (Array.isArray(sent)) return sent[0] && sent[0].message_id ? sent[0].message_id : 0;
  return sent && sent.message_id ? sent.message_id : 0;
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
    await indexAdd(env, key);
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
    await tg.sendMessage(env, chatId, deco(EMOJI.wait, `You already claimed today. Come back in about ${hours}h.`), replyParams(message));
    return;
  }
  // A claim within 48 hours of the last one keeps the streak going; each day of
  // streak adds 10 coins, up to +50.
  const kept = Number(rec.lastDaily || 0) > 0 && Date.now() - Number(rec.lastDaily) < 2 * DAILY_MS;
  rec.streak = kept ? Number(rec.streak || 0) + 1 : 1;
  const bonus = Math.min(50, (rec.streak - 1) * 10);
  rec.lastDaily = Date.now();
  rec.name = displayName(message.from);
  rec.coins = Number(rec.coins || 0) + DAILY_COINS + bonus;
  eco.users[id] = rec;
  await storePut(env, `eco:${chatId}`, eco);
  await tg.sendMessage(
    env,
    chatId,
    bonus
      ? deco(EMOJI.gift, `+${DAILY_COINS + bonus} coins (${DAILY_COINS} plus ${bonus} for a ${rec.streak}-day streak). Balance: ${rec.coins}.`)
      : deco(EMOJI.gift, `+${DAILY_COINS} coins. Balance: ${rec.coins}.`),
    replyParams(message),
  );
}

async function balanceCommand(message, env, chatId) {
  const eco = await ecoGet(env, chatId);
  const rec = eco.users[String(message.from.id)] || { coins: 0 };
  const coins = Number(rec.coins || 0);
  const all = Object.values(eco.users);
  const place = all.filter((u) => Number(u.coins || 0) > coins).length + 1;
  const wait = DAILY_MS - (Date.now() - Number(rec.lastDaily || 0));
  const lang = await chatLang(env, chatId).catch(() => "en");
  const lines = [styleTitle("🪙", t(lang, "style.wallet")), STYLE_RULE, deco(EMOJI.money, `You have ${coins} coins.`)];
  if (all.length > 1 && coins > 0) lines.push(deco(EMOJI.place, `Place ${place} of ${all.length} in this group.`));
  lines.push(wait > 0 ? deco(EMOJI.wait, `Daily bonus again in about ${Math.max(1, Math.ceil(wait / 3600000))}h.`) : deco(EMOJI.gift, "Your daily bonus is ready: daily"));
  await tg.sendMessage(env, chatId, lines.join("\n"), replyParams(message));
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
      row.push({ text: mark === " " ? "·" : mark, callback_data: `ttt:${i}` });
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
  game.msg = firstMessageId(sent);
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
  "I would tell you a UDP joke, but you might not get it.",
  "There is no place like 127.0.0.1.",
  "I changed my password to incorrect. Now the computer tells me my password is incorrect.",
  "Why do Java developers wear glasses? Because they do not C sharp.",
  "A byte walks into a bar looking down. The bartender asks what is wrong. Parity bit, it says.",
  "I asked the trainer if he could teach me the splits. He asked how flexible I am. I said I can do Tuesdays.",
  "I only know 25 letters of the alphabet. I do not know y.",
  "Why did the coffee file a police report? It got mugged.",
  "I used to hate facial hair, then it grew on me.",
  "The elevator is out of order today. Sorry, I cannot take you up on that.",
  "My wifi is like my mood: usually fine, then gone for no reason.",
  "I told my plants a joke. They did not laugh. Tough crowd, very rooted.",
  "Why did the scarecrow win an award? He was outstanding in his field.",
  "I am reading a book about anti-gravity. Impossible to put down.",
  "What do you call a fake noodle? An impasta.",
  "I would give you a joke about construction, but I am still working on it.",
  "Why did the math book look sad? Too many problems.",
  "My phone autocorrected a message to my boss. Now I have a new job.",
  "Why do bees stay in their hives in winter? Swarm.",
  "I asked the mirror who is the funniest person here. The mirror cracked up.",
  "The past, the present and the future walk into a bar. It was tense.",
  "Never trust an atom. They make up everything.",
  "I have a joke about time travel, but you did not like it.",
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
  await tg.sendMessage(env, chatId, `😂 ${escapeHtml(pickFrom(JOKES))}`, {
    reply_markup: { inline_keyboard: [[{ text: "Another joke", callback_data: "jk:joke" }, { text: "🤖 AI joke", callback_data: "gm:aijoke" }]] },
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
    cacheBegin(env);
    const geoUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1&language=en&format=json`;
    const geo = await cached(geoUrl, async () => {
      const geoRes = await fetch(geoUrl);
      return geoRes.json();
    });
    const place = geo && Array.isArray(geo.results) ? geo.results[0] : null;
    if (!place) {
      await tg.sendMessage(env, chatId, `I could not find a place called ${city}.`, replyParams(message));
      return;
    }
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}&current=temperature_2m,relative_humidity_2m,wind_speed_10m,weather_code&timezone=auto`;
    const data = await cached(url, async () => {
      const res = await fetch(url);
      return res.json();
    });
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
    await tg.sendMessage(env, chatId, t(await chatLang(env, chatId), "err.admins"), replyParams(message));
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
    await tg.sendMessage(env, chatId, t(await chatLang(env, chatId), "err.admins"), replyParams(message));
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
  const jobs = [
    "You delivered pizza on a scooter.",
    "You fixed the group's Wi-Fi.",
    "You walked three dogs without losing one.",
    "You wrote a very confident bug report.",
    "You sold lemonade at the bus stop.",
    "You moderated a debate about pineapple pizza.",
    "You washed the admin's car.",
    "You translated a menu with great courage.",
  ];
  const job = jobs[Math.floor(Math.random() * jobs.length)];
  rec.lastWork = Date.now();
  rec.name = displayName(message.from);
  rec.coins = Number(rec.coins || 0) + pay;
  eco.users[id] = rec;
  await storePut(env, `eco:${chatId}`, eco);
  await tg.sendMessage(env, chatId, `${job} +${pay} coins. Balance: ${rec.coins}.`, replyParams(message));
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

// --- channel feeds, digests, anti-raid, roles, filters, notes, voice ---------

const FEED_MAX_CHANNELS = 10;
const GLOBAL_MAX_CHANNELS = 10;
const FEED_CACHE_MS = 5 * 60 * 1000;
const KNOWN_CHATS = new Set();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Every chat that ever talked to the bot, so a global broadcast can reach it.
// The key name carries the id, so listing keys is enough to send.
async function rememberChat(env, chat) {
  if (!env || !env.STATE || !chat || !chat.id) return;
  const key = `chat:${chat.id}`;
  if (KNOWN_CHATS.has(key)) return;
  const existing = await env.STATE.get(key);
  if (existing) {
    KNOWN_CHATS.add(key);
    return;
  }
  await env.STATE.put(
    key,
    JSON.stringify({ id: chat.id, type: chat.type || "", title: chat.title || chat.username || "", at: Date.now() })
  );
  await indexAdd(env, key);
  KNOWN_CHATS.add(key);
}

async function forgetChat(env, chatId) {
  if (!env || !env.STATE) return;
  const key = `chat:${chatId}`;
  await env.STATE.delete(key).catch(() => {});
  KNOWN_CHATS.delete(key);
}

async function listKnownChatIds(env) {
  const keys = await kvList(env, "chat:");
  return keys.map((key) => key.slice(5)).filter(Boolean);
}

function feedCacheKey(channelId) {
  return `yt:${channelId}`;
}

// One feed read per channel every five minutes is enough: YouTube publishes a
// video far less often than that, and the RSS endpoint is not ours to hammer.
async function cachedFeed(env, channelId) {
  const cached = await storeGet(env, feedCacheKey(channelId));
  if (cached && cached.at && Date.now() - cached.at < FEED_CACHE_MS && Array.isArray(cached.videos)) return cached;
  const feed = await fetchFeed(channelId);
  if (!feed) return cached || null;
  const fresh = { at: Date.now(), title: feed.title, videos: feed.videos };
  await storePut(env, feedCacheKey(channelId), fresh, 1800).catch(() => {});
  return fresh;
}

function feedHelpText() {
  return [
    "<b>Channel feed</b>",
    "feed add @handle - post this channel's new videos here",
    "feed list - what this group and the global broadcast follow",
    "feed remove 1 - stop one channel (number from feed list)",
    "feed off / feed on - stop or resume posts in this group",
    "",
    "<b>Global broadcast</b> (bot owner only)",
    "feed global add @handle - every new video goes to every chat that uses the bot",
    "feed global remove UCxxxxxxxxxxxxxxxxxxxxxx",
    "feed broadcast on|off",
  ].join("\n");
}

async function feedOwner(env) {
  if (env && env.OWNER_ID) return String(env.OWNER_ID);
  const stored = await storeGet(env, "cfg:owner");
  return stored && stored.id ? String(stored.id) : "";
}

async function feedCommand(message, env, args, settings) {
  const chatId = message.chat.id;
  const parts = String(args || "").trim().split(/\s+/).filter(Boolean);
  const sub = (parts[0] || "").toLowerCase();

  if (sub === "global" || sub === "broadcast") {
    await globalFeedCommand(message, env, sub === "broadcast" ? parts : parts.slice(1));
    return;
  }

  if (sub === "add") {
    const raw = parts.slice(1).join(" ").trim();
    if (!raw) {
      await tg.sendMessage(env, chatId, "Usage: feed add @handle or feed add UCxxxxxxxxxxxxxxxxxxxxxx", replyParams(message));
      return;
    }
    const list = Array.isArray(settings.feed.channels) ? settings.feed.channels : [];
    if (list.length >= FEED_MAX_CHANNELS) {
      await tg.sendMessage(env, chatId, `This group already follows ${FEED_MAX_CHANNELS} channels. Remove one first.`, replyParams(message));
      return;
    }
    await tg.sendChatAction(env, chatId, "typing").catch(() => {});
    const channel = await resolveChannel(raw);
    if (!channel) {
      await tg.sendMessage(
        env,
        chatId,
        "I could not find that channel. Use the channel id (starts with UC) or an @handle.",
        replyParams(message)
      );
      return;
    }
    const next = list.filter((item) => item.id !== channel.id);
    next.push({
      id: channel.id,
      title: channel.title,
      handle: channel.handle || "",
      lastVideoId: channel.lastVideoId || "",
      addedAt: Date.now(),
    });
    await saveSettings(env, chatId, { feed: { channels: next, enabled: true } });
    await tg.sendMessage(
      env,
      chatId,
      `Added ${escapeHtml(channel.title)}. The next new video gets posted here.`,
      replyParams(message)
    );
    return;
  }

  if (sub === "remove" || sub === "del" || sub === "delete") {
    const raw = parts.slice(1).join(" ").trim();
    if (!raw) {
      await tg.sendMessage(env, chatId, "Usage: feed remove 1 (the number from feed list)", replyParams(message));
      return;
    }
    const list = Array.isArray(settings.feed.channels) ? settings.feed.channels : [];
    let next = list;
    if (/^\d+$/.test(raw)) {
      const index = Number(raw) - 1;
      if (index < 0 || index >= list.length) {
        await tg.sendMessage(env, chatId, "There is no channel with that number. Type feed list.", replyParams(message));
        return;
      }
      next = list.filter((_, i) => i !== index);
    } else {
      const needle = raw.toLowerCase().replace(/^@/, "");
      next = list.filter(
        (item) => item.id !== raw && String(item.handle || "").toLowerCase() !== needle && String(item.title || "").toLowerCase() !== needle
      );
      if (next.length === list.length) {
        await tg.sendMessage(env, chatId, `This group does not follow ${escapeHtml(raw)}.`, replyParams(message));
        return;
      }
    }
    await saveSettings(env, chatId, { feed: { channels: next } });
    await tg.sendMessage(env, chatId, `Removed. ${next.length} channel(s) left in this group.`, replyParams(message));
    return;
  }

  if (sub === "on" || sub === "off") {
    await saveSettings(env, chatId, { feed: { enabled: sub === "on" } });
    await tg.sendMessage(
      env,
      chatId,
      sub === "on" ? "Feed posts on for this group." : "Feed posts off for this group. The subscriptions are kept.",
      replyParams(message)
    );
    return;
  }

  if (sub === "list") {
    const global = (await storeGet(env, "cfg:feed")) || { channels: [] };
    const globalChannels = Array.isArray(global.channels) ? global.channels : [];
    const own = Array.isArray(settings.feed.channels) ? settings.feed.channels : [];
    const lines = ["<b>Global broadcast</b>", `Broadcast: ${global.broadcast === false ? "off" : "on"}`];
    lines.push(
      globalChannels.length
        ? globalChannels.map((item) => `- ${escapeHtml(item.title || item.id)} (${item.id})`).join("\n")
        : "- no channels subscribed"
    );
    lines.push("", "<b>This group</b>", `Posts: ${settings.feed.enabled ? "on" : "off"}`);
    lines.push(
      own.length
        ? own.map((item, i) => `${i + 1}. ${escapeHtml(item.title || item.id)} (${item.id})`).join("\n")
        : "- no channels subscribed"
    );
    await tg.sendMessage(env, chatId, lines.join("\n"), { parse_mode: "HTML", ...replyParams(message) });
    return;
  }

  await tg.sendMessage(env, chatId, feedHelpText(), { parse_mode: "HTML", ...replyParams(message) });
}

async function globalFeedCommand(message, env, rest) {
  const chatId = message.chat.id;
  const sub = (rest[0] || "").toLowerCase();
  const owner = await feedOwner(env);
  if (owner && String(owner) !== String(message.from.id)) {
    await tg.sendMessage(
      env,
      chatId,
      `The global broadcast is controlled by the bot owner (id ${owner}).`,
      replyParams(message)
    );
    return;
  }
  if (!owner) await storePut(env, "cfg:owner", { id: message.from.id, at: Date.now() });

  const cfg = (await storeGet(env, "cfg:feed")) || { broadcast: true, channels: [] };
  const channels = Array.isArray(cfg.channels) ? cfg.channels : [];

  if (sub === "broadcast") {
    const value = (rest[1] || "").toLowerCase();
    if (value !== "on" && value !== "off") {
      await tg.sendMessage(
        env,
        chatId,
        `Global broadcast is ${cfg.broadcast === false ? "off" : "on"}.\nUse: feed broadcast on|off`,
        replyParams(message)
      );
      return;
    }
    await storePut(env, "cfg:feed", { ...cfg, channels, broadcast: value === "on" });
    await tg.sendMessage(
      env,
      chatId,
      value === "on" ? "Global broadcast on." : "Global broadcast off. The channels stay subscribed.",
      replyParams(message)
    );
    return;
  }

  if (sub === "add") {
    const raw = rest.slice(1).join(" ").trim();
    if (!raw) {
      await tg.sendMessage(env, chatId, "Usage: feed global add @handle", replyParams(message));
      return;
    }
    if (channels.length >= GLOBAL_MAX_CHANNELS) {
      await tg.sendMessage(env, chatId, `The global broadcast already follows ${GLOBAL_MAX_CHANNELS} channels.`, replyParams(message));
      return;
    }
    await tg.sendChatAction(env, chatId, "typing").catch(() => {});
    const channel = await resolveChannel(raw);
    if (!channel) {
      await tg.sendMessage(env, chatId, "I could not find that channel. Use the channel id (starts with UC) or an @handle.", replyParams(message));
      return;
    }
    const next = channels.filter((item) => item.id !== channel.id);
    next.push({
      id: channel.id,
      title: channel.title,
      handle: channel.handle || "",
      lastVideoId: channel.lastVideoId || "",
      addedAt: Date.now(),
    });
    await storePut(env, "cfg:feed", { ...cfg, channels: next, broadcast: cfg.broadcast !== false });
    await tg.sendMessage(
      env,
      chatId,
      `Global: ${escapeHtml(channel.title)} added. New videos go to every chat that uses the bot.`,
      replyParams(message)
    );
    return;
  }

  if (sub === "remove" || sub === "del" || sub === "delete") {
    const raw = rest.slice(1).join(" ").trim().toLowerCase().replace(/^@/, "");
    const next = channels.filter(
      (item) => item.id.toLowerCase() !== raw && String(item.handle || "").toLowerCase() !== raw
    );
    if (!raw || next.length === channels.length) {
      await tg.sendMessage(env, chatId, "Usage: feed global remove UCxxxxxxxxxxxxxxxxxxxxxx", replyParams(message));
      return;
    }
    await storePut(env, "cfg:feed", { ...cfg, channels: next });
    await tg.sendMessage(env, chatId, "Removed from the global broadcast.", replyParams(message));
    return;
  }

  const lines = [
    "<b>Global broadcast</b>",
    `Broadcast: ${cfg.broadcast === false ? "off" : "on"}`,
    channels.length
      ? channels.map((item) => `- ${escapeHtml(item.title || item.id)} (${item.id})`).join("\n")
      : "- no channels subscribed",
    "",
    "feed global add @handle, feed global remove <id>, feed broadcast on|off",
  ];
  await tg.sendMessage(env, chatId, lines.join("\n"), { parse_mode: "HTML", ...replyParams(message) });
}

async function broadcastVideo(env, channel, video) {
  const chatIds = await listKnownChatIds(env);
  if (!chatIds.length) {
    console.log("feed broadcast: no chats registered yet", channel.id, video.id);
    return { sent: 0, dropped: 0 };
  }
  const text = [
    `<b>New video from ${escapeHtml(channel.title || "a channel")}</b>`,
    escapeHtml(video.title),
    video.link,
  ].join("\n");
  let sent = 0;
  let dropped = 0;
  for (const chatId of chatIds) {
    try {
      await tg.sendMessage(env, chatId, text, { parse_mode: "HTML" });
      sent += 1;
    } catch (err) {
      const detail = String((err && err.body) || (err && err.message) || "");
      if (/blocked|kicked|chat not found|deactivated|not a member|chat_id is empty/i.test(detail)) {
        await forgetChat(env, chatId);
        dropped += 1;
      }
    }
    // Telegram allows roughly 30 messages a second overall. 45ms between sends
    // keeps a broadcast well inside that.
    await sleep(45);
  }
  console.log(`feed broadcast ${channel.id} ${video.id}: sent ${sent}, dropped ${dropped}`);
  return { sent, dropped };
}

async function runGlobalFeed(env) {
  const cfg = await storeGet(env, "cfg:feed");
  if (!cfg || !Array.isArray(cfg.channels) || !cfg.channels.length) return;
  let changed = false;
  for (const channel of cfg.channels) {
    const feed = await cachedFeed(env, channel.id);
    if (!feed) continue;
    const picked = pickNewVideos(feed.videos, channel.lastVideoId);
    if (picked.videos.length && cfg.broadcast !== false) {
      for (const video of picked.videos) await broadcastVideo(env, channel, video);
    }
    if (picked.nextLastId && picked.nextLastId !== channel.lastVideoId) {
      channel.lastVideoId = picked.nextLastId;
      changed = true;
    }
  }
  if (changed) await storePut(env, "cfg:feed", cfg);
}

async function runGroupFeeds(env) {
  const keys = await kvList(env, "g:");
  if (!keys.length) return;
  const cache = new Map();
  for (const key of keys) {
    const chatId = key.slice(2);
    const settings = await getSettings(env, chatId).catch(() => null);
    const feed = settings && settings.feed;
    if (!feed || feed.enabled === false || !Array.isArray(feed.channels) || !feed.channels.length) continue;
    let changed = false;
    for (const channel of feed.channels) {
      let data = cache.get(channel.id);
      if (data === undefined) {
        data = await cachedFeed(env, channel.id);
        cache.set(channel.id, data);
      }
      if (!data) continue;
      const picked = pickNewVideos(data.videos, channel.lastVideoId);
      for (const video of picked.videos) {
        await tg
          .sendMessage(
            env,
            chatId,
            `<b>New video from ${escapeHtml(channel.title || data.title || "the channel")}</b>\n${escapeHtml(video.title)}\n${video.link}`,
            { parse_mode: "HTML" }
          )
          .catch(() => {});
      }
      if (picked.nextLastId && picked.nextLastId !== channel.lastVideoId) {
        channel.lastVideoId = picked.nextLastId;
        changed = true;
      }
    }
    if (changed) await saveSettings(env, chatId, { feed: { channels: feed.channels } });
  }
}

// --- daily digest ------------------------------------------------------------

async function digestCommand(message, env, args, settings) {
  const chatId = message.chat.id;
  const parts = String(args || "").trim().split(/\s+/).filter(Boolean);
  const sub = (parts[0] || "").toLowerCase();
  const current = settings.digest || {};

  if (sub === "on") {
    if (!current.time) {
      await tg.sendMessage(env, chatId, "Set the hour first: digest time 20:00 (UTC).", replyParams(message));
      return;
    }
    await saveSettings(env, chatId, { digest: { enabled: true } });
    await tg.sendMessage(env, chatId, `Daily digest on at ${current.time} UTC.`, replyParams(message));
    return;
  }
  if (sub === "off") {
    await saveSettings(env, chatId, { digest: { enabled: false } });
    await tg.sendMessage(env, chatId, "Daily digest off.", replyParams(message));
    return;
  }
  if (sub === "time") {
    const match = (parts[1] || "").match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
    if (!match) {
      await tg.sendMessage(env, chatId, "Usage: digest time 20:00 (24h, UTC)", replyParams(message));
      return;
    }
    const time = `${match[1].padStart(2, "0")}:${match[2]}`;
    await saveSettings(env, chatId, { digest: { time, enabled: true } });
    await tg.sendMessage(env, chatId, `Daily digest on at ${time} UTC.`, replyParams(message));
    return;
  }
  if (sub === "count") {
    const value = Number(parts[1]);
    if (!Number.isInteger(value) || value < 10 || value > 200) {
      await tg.sendMessage(env, chatId, "Usage: digest count 50 (10 to 200 messages)", replyParams(message));
      return;
    }
    await saveSettings(env, chatId, { digest: { count: value } });
    await tg.sendMessage(env, chatId, `The digest covers the last ${value} messages.`, replyParams(message));
    return;
  }
  await tg.sendMessage(
    env,
    chatId,
    [
      `Daily digest: ${current.enabled ? `on at ${current.time} UTC` : "off"}`,
      `Messages covered: ${current.count || 50}`,
      "",
      "digest on | digest off | digest time 20:00 | digest count 50",
    ].join("\n"),
    replyParams(message)
  );
}

async function runDigests(env) {
  const keys = await kvList(env, "g:");
  if (!keys.length) return;
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  const hhmm = `${String(now.getUTCHours()).padStart(2, "0")}:${String(now.getUTCMinutes()).padStart(2, "0")}`;
  for (const key of keys) {
    const chatId = key.slice(2);
    const settings = await getSettings(env, chatId).catch(() => null);
    const digest = settings && settings.digest;
    if (!digest || !digest.enabled || !digest.time || digest.time !== hhmm) continue;
    if (digest.lastRun === today) continue;
    const entries = await readLog(env, chatId, Math.min(200, Number(digest.count) || 50));
    if (entries.length < 3) {
      await saveSettings(env, chatId, { digest: { lastRun: today } });
      continue;
    }
    let text = "";
    try {
      const out = await summarize(env, { entries, preferred: settings.ai.provider, lang: langOf(settings) });
      text = out.text;
    } catch {
      text = "";
    }
    if (text) {
      await tg
        .sendMessage(env, chatId, `<b>Daily digest</b> (last ${entries.length} messages)\n${text}`, { parse_mode: "HTML" })
        .catch(() => {});
    }
    await saveSettings(env, chatId, { digest: { lastRun: today } });
  }
}

// --- anti-raid ---------------------------------------------------------------

async function raidCommand(message, env, args, settings) {
  const chatId = message.chat.id;
  const parts = String(args || "").trim().split(/\s+/).filter(Boolean);
  const sub = (parts[0] || "").toLowerCase();
  const current = settings.raid || {};

  if (sub === "on" || sub === "off") {
    await saveSettings(env, chatId, { raid: { enabled: sub === "on" } });
    await tg.sendMessage(env, chatId, sub === "on" ? "Anti-raid on." : "Anti-raid off.", replyParams(message));
    return;
  }
  if (sub === "threshold" || sub === "limit") {
    const value = Number(parts[1]);
    if (!Number.isInteger(value) || value < 3 || value > 500) {
      await tg.sendMessage(env, chatId, "Usage: raid threshold 20 (3 to 500 joins in one minute)", replyParams(message));
      return;
    }
    await saveSettings(env, chatId, { raid: { threshold: value } });
    await tg.sendMessage(env, chatId, `Anti-raid threshold: ${value} joins in one minute.`, replyParams(message));
    return;
  }
  await tg.sendMessage(
    env,
    chatId,
    [
      `Anti-raid: ${current.enabled === false ? "off" : "on"}${current.locked ? " (the group is locked now)" : ""}`,
      `Threshold: ${current.threshold || 20} joins in one minute`,
      "",
      "raid on | raid off | raid threshold 20 | unlock (to reopen a locked group)",
    ].join("\n"),
    replyParams(message)
  );
}

async function noteJoinForRaid(env, chat, settings) {
  const raid = (settings && settings.raid) || {};
  if (raid.enabled === false) return null;
  const chatId = chat.id;
  const threshold = Math.max(3, Number(raid.threshold) || 20);
  let count = 1;
  if (env.STATE) {
    const minute = Math.floor(Date.now() / 60000);
    const key = `raid:${chatId}:${minute}`;
    count = Number((await env.STATE.get(key)) || 0) + 1;
    await env.STATE.put(key, String(count), { expirationTtl: 900 }).catch(() => {});
  }
  if (raid.locked) return { locked: true, count };
  if (count < threshold) return { locked: false, count };

  let locked = false;
  try {
    await tg.api(env, "setChatPermissions", { chat_id: chatId, permissions: { can_send_messages: false } });
    locked = true;
  } catch {
    await warnRights(env, chatId);
  }
  await saveSettings(env, chatId, { raid: { locked } });
  const line = locked
    ? `Anti-raid: ${count} members joined within a minute (limit ${threshold}). The group is locked. An admin can run unlock.`
    : `Anti-raid: ${count} members joined within a minute (limit ${threshold}). I could not lock the group; give me the restrict permission.`;
  await tg.sendMessage(env, chatId, line).catch(() => {});
  return { locked, count };
}

// --- anti-caps ---------------------------------------------------------------

function isMostlyCaps(text, cfg) {
  const minLength = Number(cfg && cfg.minLength) || 12;
  const percent = Number(cfg && cfg.percent) || 70;
  const clean = String(text || "").trim();
  if (clean.length < minLength) return false;
  const letters = clean.match(/[A-Za-z]/g) || [];
  if (letters.length < 8) return false;
  const upper = letters.filter((letter) => letter >= "A" && letter <= "Z").length;
  return (upper / letters.length) * 100 >= percent;
}

async function anticapsCommand(message, env, args, settings) {
  const chatId = message.chat.id;
  const parts = String(args || "").trim().split(/\s+/).filter(Boolean);
  const sub = (parts[0] || "").toLowerCase();
  const current = settings.anticaps || {};

  if (sub === "on" || sub === "off") {
    await saveSettings(env, chatId, { anticaps: { enabled: sub === "on" } });
    await tg.sendMessage(
      env,
      chatId,
      sub === "on"
        ? `Anti-caps on: messages that are mostly capitals (${current.minLength || 12}+ characters, ${current.percent || 70}% capitals) are deleted with a warning.`
        : "Anti-caps off.",
      replyParams(message)
    );
    return;
  }
  const minLength = Number(parts[0]);
  const percent = Number(parts[1]);
  if (Number.isInteger(minLength) && Number.isInteger(percent) && minLength >= 5 && minLength <= 200 && percent >= 50 && percent <= 100) {
    await saveSettings(env, chatId, { anticaps: { minLength, percent } });
    await tg.sendMessage(
      env,
      chatId,
      `Anti-caps: messages of ${minLength}+ characters with ${percent}% capitals are removed.`,
      replyParams(message)
    );
    return;
  }
  await tg.sendMessage(
    env,
    chatId,
    [
      `Anti-caps: ${current.enabled ? "on" : "off"}`,
      `Rule: ${current.minLength || 12}+ characters and ${current.percent || 70}% capitals`,
      "",
      "anticaps on | anticaps off | anticaps 15 80 (characters and percentage)",
    ].join("\n"),
    replyParams(message)
  );
}

// --- AI moderation -----------------------------------------------------------

async function aiVerdict(env, chatId, text) {
  if (!allowCheck(chatId)) return null;
  try {
    return await classifyMessage(env, text);
  } catch {
    return null;
  }
}

async function aimodCommand(message, env, args, settings) {
  const chatId = message.chat.id;
  const value = String(args || "").trim().toLowerCase();
  if (value === "on" || value === "off") {
    await saveSettings(env, chatId, { antispam: { ai: value === "on" } });
    await tg.sendMessage(
      env,
      chatId,
      value === "on"
        ? "AI moderation on: messages that pass the keyword and link rules get a second look from the model."
        : "AI moderation off. Keyword, link, flood and forward rules still run.",
      replyParams(message)
    );
    return;
  }
  await tg.sendMessage(
    env,
    chatId,
    [
      `AI moderation: ${settings.antispam.ai === false ? "off" : "on"}`,
      `Runs only while anti-spam is on: ${settings.antispam.enabled ? "yes" : "no"}`,
      "",
      "aimod on | aimod off",
    ].join("\n"),
    replyParams(message)
  );
}

// --- roles by XP level -------------------------------------------------------

async function roleCommand(message, env, args, settings) {
  const chatId = message.chat.id;
  const parts = String(args || "").trim().split(/\s+/).filter(Boolean);
  const sub = (parts[0] || "").toLowerCase();
  const list = Array.isArray(settings.roles.items) ? settings.roles.items : [];

  if (sub === "add" || sub === "set") {
    const level = Number(parts[1]);
    const role = parts.slice(2).join(" ").trim();
    if (!Number.isInteger(level) || level < 1 || level > 200 || !role) {
      await tg.sendMessage(env, chatId, "Usage: role add 5 Regular (level and role name)", replyParams(message));
      return;
    }
    const next = list.filter((item) => Number(item.level) !== level);
    next.push({ level, role: role.slice(0, 32) });
    next.sort((a, b) => a.level - b.level);
    await saveSettings(env, chatId, { roles: { items: next.slice(-30) } });
    await tg.sendMessage(env, chatId, `Level ${level} now gives the role "${escapeHtml(role.slice(0, 32))}".`, {
      parse_mode: "HTML",
      ...replyParams(message),
    });
    return;
  }
  if (sub === "del" || sub === "delete" || sub === "remove") {
    const level = Number(parts[1]);
    const next = list.filter((item) => Number(item.level) !== level);
    if (!Number.isInteger(level) || next.length === list.length) {
      await tg.sendMessage(env, chatId, "Usage: role del 5", replyParams(message));
      return;
    }
    await saveSettings(env, chatId, { roles: { items: next } });
    await tg.sendMessage(env, chatId, `Role for level ${level} removed.`, replyParams(message));
    return;
  }
  const lines = ["<b>Roles by level</b>"];
  lines.push(
    list.length
      ? list.map((item) => `Level ${item.level}: ${escapeHtml(item.role)}`).join("\n")
      : "No roles yet. Add one with: role add 5 Regular"
  );
  lines.push("", "role add 5 Regular | role del 5 | role list");
  await tg.sendMessage(env, chatId, lines.join("\n"), { parse_mode: "HTML", ...replyParams(message) });
}

async function grantRole(env, chatId, user, level, settings) {
  const list = (settings.roles && settings.roles.items) || [];
  if (!list.length || !user || !user.id) return;
  const hit = list
    .filter((item) => Number(item.level) <= level)
    .sort((a, b) => Number(b.level) - Number(a.level))[0];
  if (!hit) return;
  const key = `role:${chatId}:${user.id}`;
  const stored = await storeGet(env, key);
  if (stored && stored.role === hit.role && Number(stored.level) >= Number(hit.level)) return;
  await storePut(env, key, { role: hit.role, level: hit.level, at: Date.now() });

  let titleSet = false;
  try {
    const member = await tg.getChatMember(env, chatId, user.id);
    if (member && member.status === "administrator") {
      await tg.api(env, "setChatAdministratorCustomTitle", {
        chat_id: chatId,
        user_id: user.id,
        custom_title: String(hit.role).slice(0, 16),
      });
      titleSet = true;
    }
  } catch {
    titleSet = false;
  }
  const note = titleSet ? "" : " Telegram only shows custom titles on admins, so the role is kept and shown in rank.";
  await tg
    .sendMessage(
      env,
      chatId,
      `${mention(user)} reached level ${level} and earned the role ${escapeHtml(hit.role)}.${note}`,
      { parse_mode: "HTML" }
    )
    .catch(() => {});
}

// --- auto-replies ------------------------------------------------------------

async function filterCommand(message, env, args, settings) {
  const chatId = message.chat.id;
  const parts = String(args || "").trim().split(/\s+/).filter(Boolean);
  const sub = (parts[0] || "").toLowerCase();
  const items = Array.isArray(settings.filters.items) ? settings.filters.items : [];

  if (sub === "add" || sub === "set") {
    const rest = String(args).trim().slice(parts[0].length).trim();
    const pieces = rest.split("|");
    const trigger = (pieces[0] || "").trim().toLowerCase();
    const response = pieces.slice(1).join("|").trim();
    if (!trigger || !response) {
      await tg.sendMessage(env, chatId, "Usage: filter add trigger | response", replyParams(message));
      return;
    }
    if (trigger.length < 2 || trigger.length > 60) {
      await tg.sendMessage(env, chatId, "The trigger must be between 2 and 60 characters.", replyParams(message));
      return;
    }
    const next = items.filter((item) => item.trigger !== trigger);
    if (next.length >= 30) {
      await tg.sendMessage(env, chatId, "There are already 30 auto-replies. Remove one first.", replyParams(message));
      return;
    }
    next.push({ trigger, response: response.slice(0, 600) });
    await saveSettings(env, chatId, { filters: { items: next } });
    await tg.sendMessage(env, chatId, `Auto-reply saved for "${escapeHtml(trigger)}".`, {
      parse_mode: "HTML",
      ...replyParams(message),
    });
    return;
  }
  if (sub === "del" || sub === "delete" || sub === "remove") {
    const trigger = String(args).trim().slice(parts[0].length).trim().toLowerCase();
    const next = items.filter((item) => item.trigger !== trigger);
    if (!trigger || next.length === items.length) {
      await tg.sendMessage(env, chatId, "Usage: filter del trigger", replyParams(message));
      return;
    }
    await saveSettings(env, chatId, { filters: { items: next } });
    await tg.sendMessage(env, chatId, `Auto-reply for "${escapeHtml(trigger)}" removed.`, {
      parse_mode: "HTML",
      ...replyParams(message),
    });
    return;
  }
  if (sub === "clear") {
    await saveSettings(env, chatId, { filters: { items: [] } });
    await tg.sendMessage(env, chatId, "All auto-replies removed.", replyParams(message));
    return;
  }
  const lines = ["<b>Auto-replies</b>"];
  lines.push(
    items.length
      ? items.map((item, i) => `${i + 1}. ${escapeHtml(item.trigger)} -> ${escapeHtml(item.response.slice(0, 80))}`).join("\n")
      : "No auto-replies yet."
  );
  lines.push("", "filter add trigger | response | filter list | filter del trigger");
  await tg.sendMessage(env, chatId, lines.join("\n"), { parse_mode: "HTML", ...replyParams(message) });
}

async function maybeFilterReply(message, env, text) {
  const from = message.from || {};
  if (!from.id || from.is_bot) return false;
  const settings = await getSettings(env, message.chat.id);
  const items = (settings.filters && settings.filters.items) || [];
  if (!items.length) return false;
  const lower = String(text || "").toLowerCase();
  const hit = items.find((item) => item && item.trigger && lower.includes(String(item.trigger).toLowerCase()));
  if (!hit) return false;
  if (cooling(`filter:${message.chat.id}:${hit.trigger}`, 30000)) return false;
  await tg.sendMessage(env, message.chat.id, String(hit.response).slice(0, 900), replyParams(message)).catch(() => {});
  return true;
}

// --- notes -------------------------------------------------------------------

async function noteCommand(message, env, args, isGroup) {
  const chatId = message.chat.id;
  if (!isGroup) {
    await tg.sendMessage(env, chatId, "Notes work inside groups.", replyParams(message));
    return;
  }
  const settings = await getSettings(env, chatId);
  const items = Array.isArray(settings.notes.items) ? settings.notes.items : [];
  const raw = String(args || "").trim();
  const parts = raw.split(/\s+/).filter(Boolean);
  const sub = (parts[0] || "").toLowerCase();

  if (!raw) {
    const lines = ["<b>Notes</b>"];
    lines.push(
      items.length ? items.map((item) => `- ${escapeHtml(item.name)}`).join("\n") : "No notes saved yet."
    );
    lines.push("", "note save name | text (admins) | note name | notes");
    await tg.sendMessage(env, chatId, lines.join("\n"), { parse_mode: "HTML", ...replyParams(message) });
    return;
  }

  if (sub === "save" || sub === "add" || sub === "set" || sub === "del" || sub === "delete") {
    if (!(await requireAdmin(message, env))) {
      await tg.sendMessage(env, chatId, "Saving notes is for admins only.", replyParams(message));
      return;
    }
    if (sub === "del" || sub === "delete") {
      const name = raw.slice(parts[0].length).trim().toLowerCase();
      const next = items.filter((item) => item.name !== name);
      if (!name || next.length === items.length) {
        await tg.sendMessage(env, chatId, "Usage: note del name", replyParams(message));
        return;
      }
      await saveSettings(env, chatId, { notes: { items: next } });
      await tg.sendMessage(env, chatId, `Note "${escapeHtml(name)}" deleted.`, { parse_mode: "HTML", ...replyParams(message) });
      return;
    }
    const rest = raw.slice(parts[0].length).trim();
    const pieces = rest.split("|");
    const name = (pieces[0] || "").trim().toLowerCase().slice(0, 40);
    const body = pieces.slice(1).join("|").trim();
    if (!name || !body) {
      await tg.sendMessage(env, chatId, "Usage: note save name | text", replyParams(message));
      return;
    }
    const next = items.filter((item) => item.name !== name);
    if (next.length >= 50) {
      await tg.sendMessage(env, chatId, "There are already 50 notes. Delete one first.", replyParams(message));
      return;
    }
    next.push({ name, text: body.slice(0, 1500), by: displayName(message.from || {}), at: Date.now() });
    await saveSettings(env, chatId, { notes: { items: next } });
    await tg.sendMessage(env, chatId, `Note "${escapeHtml(name)}" saved.`, { parse_mode: "HTML", ...replyParams(message) });
    return;
  }

  if (sub === "list") {
    const lines = ["<b>Notes</b>"];
    lines.push(items.length ? items.map((item) => `- ${escapeHtml(item.name)}`).join("\n") : "No notes saved yet.");
    await tg.sendMessage(env, chatId, lines.join("\n"), { parse_mode: "HTML", ...replyParams(message) });
    return;
  }

  const name = raw.toLowerCase();
  const found = items.find((item) => item.name === name);
  if (!found) {
    await tg.sendMessage(
      env,
      chatId,
      items.length
        ? `No note called "${escapeHtml(name)}". Notes: ${items.map((item) => item.name).join(", ")}`
        : "No notes saved yet. Admins can add one with: note save name | text",
      { parse_mode: "HTML", ...replyParams(message) }
    );
    return;
  }
  await tg.sendMessage(env, chatId, `<b>${escapeHtml(found.name)}</b>\n${escapeHtml(found.text)}`, {
    parse_mode: "HTML",
    ...replyParams(message),
  });
}

// --- voice notes -------------------------------------------------------------

async function voiceCommand(message, env, args, settings) {
  const chatId = message.chat.id;
  const parts = String(args || "").trim().split(/\s+/).filter(Boolean);
  const first = (parts[0] || "").toLowerCase();
  if (first === "every") {
    const rest = String(args).trim().slice(5).trim();
    if (/^off$/i.test(rest)) {
      await saveSettings(env, chatId, { voiceAnnounce: { time: "", text: "", lastRun: "" } });
      await tg.sendMessage(env, chatId, "Recurring voice note cleared.", replyParams(message));
      return;
    }
    const match = rest.match(/^(\d{1,2}:\d{2})\s+([\s\S]+)$/);
    if (!match) {
      await tg.sendMessage(env, chatId, "Usage: voice every 09:00 Good morning, everyone. (UTC)", replyParams(message));
      return;
    }
    const [hh, mm] = match[1].split(":");
    const time = `${hh.padStart(2, "0")}:${mm}`;
    await saveSettings(env, chatId, { voiceAnnounce: { time, text: match[2].slice(0, 500), lastRun: "" } });
    await tg.sendMessage(
      env,
      chatId,
      `Recurring voice note set for ${time} UTC. Turn text to speech on with tts on, and it will actually speak.`,
      replyParams(message)
    );
    return;
  }
  if (first === "reply") {
    const on = (parts[1] || "").toLowerCase();
    if (on !== "on" && on !== "off") {
      await tg.sendMessage(env, chatId, `Voice replies: ${settings.voice && settings.voice.reply ? "on" : "off"}\nUse: voice reply on|off`, replyParams(message));
      return;
    }
    await saveSettings(env, chatId, { voice: { reply: on === "on" } });
    await tg.sendMessage(
      env,
      chatId,
      on === "on" ? "Voice replies on: reply to me with a voice note and I answer with one." : "Voice replies off.",
      replyParams(message)
    );
    return;
  }
  const value = String(args || "").trim().toLowerCase();
  if (value === "on" || value === "off") {
    await saveSettings(env, chatId, { voice: { enabled: value === "on" } });
    await tg.sendMessage(
      env,
      chatId,
      value === "on"
        ? "Voice transcription on. Reply to a voice note with transcribe to read it out."
        : "Voice transcription off.",
      replyParams(message)
    );
    return;
  }
  await tg.sendMessage(
    env,
    chatId,
    [
      `Voice transcription: ${settings.voice.enabled ? "on" : "off"}`,
      "Members reply to a voice note with transcribe.",
      "",
      "voice on | voice off",
    ].join("\n"),
    replyParams(message)
  );
}

function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function transcribeCommand(message, env, isGroup) {
  const chatId = message.chat.id;
  if (!isGroup) {
    await tg.sendMessage(env, chatId, "Voice transcription works inside groups.", replyParams(message));
    return;
  }
  const settings = await getSettings(env, chatId);
  if (!settings.voice || !settings.voice.enabled) {
    await tg.sendMessage(env, chatId, "Voice transcription is off in this group. Admins: voice on", replyParams(message));
    return;
  }
  const target = message.reply_to_message;
  const voice = target && (target.voice || target.audio || target.video_note);
  if (!voice) {
    await tg.sendMessage(env, chatId, "Reply to a voice note with transcribe.", replyParams(message));
    return;
  }
  if (Number(voice.duration) > 600) {
    await tg.sendMessage(env, chatId, "That voice note is longer than ten minutes. Keep it shorter.", replyParams(message));
    return;
  }
  const wait = cooling(`voice:${chatId}:${message.from && message.from.id}`, 20000);
  if (wait) {
    await tg.sendMessage(env, chatId, `A transcription just ran. Wait ${wait}s.`, replyParams(message));
    return;
  }
  await tg.sendChatAction(env, chatId, "typing").catch(() => {});

  let file = null;
  try {
    file = await tg.getFile(env, voice.file_id);
  } catch {
    file = null;
  }
  if (!file || !file.file_path) {
    await tg.sendMessage(env, chatId, "I could not fetch that voice note from Telegram.", replyParams(message));
    return;
  }
  if (Number(file.file_size) > 18 * 1024 * 1024) {
    await tg.sendMessage(env, chatId, "That file is too large to transcribe.", replyParams(message));
    return;
  }
  let buffer = null;
  try {
    const res = await fetch(tg.fileUrl(env, file.file_path));
    if (!res.ok) throw new Error(`download ${res.status}`);
    buffer = await res.arrayBuffer();
  } catch {
    buffer = null;
  }
  if (!buffer) {
    await tg.sendMessage(env, chatId, "I could not download that voice note.", replyParams(message));
    return;
  }

  const mimeType = voice.mime_type || (voice.video_note ? "video/mp4" : "audio/ogg");
  let transcript = "";
  try {
    transcript = await transcribeAudio(env, { data: toBase64(buffer), mimeType });
  } catch (err) {
    const detail = env.SHOW_DIAGNOSTICS === "1" && err ? `\n\n${String(err.message || err).slice(0, 160)}` : "";
    await tg.sendMessage(env, chatId, `Transcription failed.${detail}`, replyParams(message));
    return;
  }
  const clean = String(transcript || "").trim();
  if (!clean || /^\(no speech\)$/i.test(clean)) {
    await tg.sendMessage(env, chatId, "I could not hear any speech in that voice note.", replyParams(message));
    return;
  }
  await tg.sendMessage(env, chatId, `<b>Transcript</b>\n${escapeHtml(clean.slice(0, 3500))}`, {
    parse_mode: "HTML",
    ...replyParams(message),
  });
}

// --- away, mutes, purge, dashboard, settings io, voice -----------------------

function afkKey(chatId, userId) {
  return `afk:${chatId}:${userId}`;
}

// --- Astraea listens ---------------------------------------------------------

async function transcribeVoiceFile(env, voice) {
  if (Number(voice.duration) > 600) return null;
  let file = null;
  try {
    file = await tg.getFile(env, voice.file_id);
  } catch {
    return null;
  }
  if (!file || !file.file_path) return null;
  if (Number(file.file_size) > 18 * 1024 * 1024) return null;
  let buffer = null;
  try {
    const res = await fetch(tg.fileUrl(env, file.file_path));
    if (!res.ok) return null;
    buffer = await res.arrayBuffer();
  } catch {
    return null;
  }
  try {
    const text = await transcribeAudio(env, { data: toBase64(buffer), mimeType: voice.mime_type || "audio/ogg" });
    const clean = String(text || "").trim();
    if (!clean || /^\(no speech\)$/i.test(clean)) return null;
    return clean.slice(0, 3500);
  } catch {
    return null;
  }
}

// A one-line answer read aloud sounds like a machine. This asks for two to
// four spoken sentences while the text answer stays short.
async function spokenAnswer(env, text) {
  try {
    const out = await runChat(env, {
      messages: [
        {
          role: "system",
          content:
            "You write what Astraea says out loud: a warm, playful group assistant. Two to four short sentences of natural spoken English. No lists, no emoji, no stage directions, no quotes. Say only the words she should speak.",
        },
        { role: "user", content: String(text || "").slice(0, 1200) },
      ],
      maxTokens: 220,
    });
    const clean = String((out && out.text) || "").trim();
    return clean.length > 20 ? clean.slice(0, 700) : String(text || "").slice(0, 700);
  } catch {
    return String(text || "").slice(0, 700);
  }
}

async function handleVoiceNote(message, env, isGroup) {
  const chatId = message.chat.id;
  const voice = message.voice || message.audio || message.video_note;
  if (!voice) return false;
  const settings = await getSettings(env, chatId);
  if (isGroup) {
    const aimedAtHer = Boolean(message.reply_to_message && message.reply_to_message.from && message.reply_to_message.from.is_bot);
    if (!(settings.voice && settings.voice.reply) || !aimedAtHer) return false;
  }
  const wait = cooling(`vnote:${chatId}:${message.from && message.from.id}`, 15000);
  if (wait) return false;
  await tg.sendChatAction(env, chatId, "typing").catch(() => {});
  const transcript = await transcribeVoiceFile(env, voice);
  if (!transcript) {
    await tg.sendMessage(env, chatId, "I could not hear that one. Try again, or type it.", replyParams(message)).catch(() => {});
    return true;
  }
  let answer = "";
  try {
    const entries = await readLog(env, chatId, 10);
    const result = await ask(env, { question: transcript, entries, preferred: settings.ai.provider, lang: langOf(settings) });
    answer = String((result && result.text) || "").trim();
  } catch {
    answer = "";
  }
  if (!answer) {
    await tg.sendMessage(env, chatId, "My brain is in the shop for a minute. Try again shortly.", replyParams(message)).catch(() => {});
    return true;
  }
  await tg.sendMessage(env, chatId, answer.slice(0, 3500), replyParams(message)).catch(() => {});
  if (ttsAvailable(env) || langOf(settings) !== "en") {
    const script = await spokenAnswer(env, answer);
    await sendTts(env, chatId, script, { replyTo: message.message_id, speaker: settings.tts.voice, lang: langOf(settings) }).catch(() => {});
  }
  return true;
}

const PROMOTE_RIGHTS = {
  is_anonymous: false,
  can_manage_chat: true,
  can_delete_messages: true,
  can_restrict_members: true,
  can_invite_users: true,
  can_pin_messages: true,
  can_manage_video_chats: true,
  can_change_info: false,
  can_promote_members: false,
};

function rightsHint(err) {
  const detail = String((err && (err.body || err.message)) || "").toLowerCase();
  if (detail.includes("chat_admin_required") || detail.includes("not enough rights")) {
    return 'I am missing an admin right here: I need "Add new admins" and "Restrict members".';
  }
  if (detail.includes("user is an administrator")) return "They are already an admin.";
  if (detail.includes("user_admin_invalid") || detail.includes("chat owner")) return "Telegram will not let me touch the group owner.";
  if (detail.includes("custom_title") || detail.includes("custom title")) return 'Custom titles need a bot with the "Add new admins" right.';
  if (detail.includes("user not found") || detail.includes("participant")) return "Telegram does not know that id in this group.";
  const raw = String((err && (err.body || err.message)) || "").slice(0, 120);
  return raw || "Telegram said no.";
}

function titleFromArgs(args) {
  let rest = String(args || "").trim();
  const first = (rest.split(/\s+/)[0] || "").replace(/^@/, "");
  if (/^\d{4,}$/.test(first) || rest.startsWith("@")) rest = rest.split(/\s+/).slice(1).join(" ");
  return rest.trim().slice(0, 16);
}

async function promoteCommand(message, env, args) {
  const chatId = message.chat.id;
  const user = await findTarget(message, env, chatId);
  if (!user) {
    await tg.sendMessage(env, chatId, "Reply to the member, or give their id or @username.", replyParams(message));
    return;
  }
  const title = titleFromArgs(args);
  try {
    await tg.promoteChatMember(env, chatId, user.id, PROMOTE_RIGHTS);
  } catch (err) {
    await tg.sendMessage(env, chatId, `Could not promote: ${rightsHint(err)}`, replyParams(message));
    return;
  }
  if (title) {
    try {
      await tg.setChatAdministratorCustomTitle(env, chatId, user.id, title);
    } catch (err) {
      await tg.sendMessage(env, chatId, `Admin, but the title did not stick: ${rightsHint(err)}`, replyParams(message));
      return;
    }
  }
  await tg.sendMessage(env, chatId, title ? `${displayName(user)} is admin, titled "${title}".` : `${displayName(user)} is admin.`, replyParams(message));
}

async function demoteCommand(message, env) {
  const chatId = message.chat.id;
  const user = await findTarget(message, env, chatId);
  if (!user) {
    await tg.sendMessage(env, chatId, "Reply to the member, or give their id or @username.", replyParams(message));
    return;
  }
  try {
    await tg.demoteChatMember(env, chatId, user.id);
  } catch (err) {
    await tg.sendMessage(env, chatId, `Could not demote: ${rightsHint(err)}`, replyParams(message));
    return;
  }
  await tg.sendMessage(env, chatId, `${displayName(user)} is a regular member again.`, replyParams(message));
}

async function replyCommand(message, env, args) {
  const chatId = message.chat.id;
  const raw = String(args || "").trim();
  const match = raw.match(/^(\S+)\s+([\s\S]+)$/);
  if (!match) {
    await tg.sendMessage(env, chatId, "Use: reply <message id or t.me link> <text>", replyParams(message));
    return;
  }
  const target = match[1];
  const body = match[2];
  let messageId = 0;
  if (/^\d+$/.test(target)) {
    messageId = Number(target);
  } else {
    const link = target.match(/t\.me\/(?:c\/)?([A-Za-z0-9_-]+)?\/?(\d+)/i);
    if (!link) {
      await tg.sendMessage(env, chatId, "That is not a message id or a t.me link.", replyParams(message));
      return;
    }
    const where = link[1] || "";
    messageId = Number(link[2]);
    const sameChat = /^\d+$/.test(where) && `-100${where}` === String(chatId);
    if (!sameChat) {
      await tg.sendMessage(env, chatId, "That link is from another chat. I can only reply inside this one.", replyParams(message));
      return;
    }
  }
  try {
    await tg.sendMessage(env, chatId, body.slice(0, 4000), {
      reply_parameters: { message_id: messageId, allow_sending_without_reply: false },
    });
  } catch (err) {
    await tg.sendMessage(env, chatId, `Could not reply to that message: ${rightsHint(err)}`, replyParams(message));
  }
}

async function captchaCommand(message, env, args, settings) {
  const chatId = message.chat.id;
  const value = String(args || "").trim().toLowerCase();
  const on = Boolean(settings.captcha && settings.captcha.enabled);
  if (value !== "on" && value !== "off") {
    await tg.sendMessage(env, chatId, `Captcha: ${on ? "on" : "off"}\nUse: captcha on | captcha off`, replyParams(message));
    return;
  }
  await saveSettings(env, chatId, { captcha: { enabled: value === "on", offByDefault: true } });
  await tg.sendMessage(
    env,
    chatId,
    value === "on" ? "Captcha on. New members tap to stay." : "Captcha off. Everyone who joins stays.",
    replyParams(message)
  );
}

async function afkCommand(message, env, args) {
  const chatId = message.chat.id;
  const user = message.from || {};
  const reason = String(args || "").trim();
  if (/^off$/i.test(reason)) {
    await storeDel(env, afkKey(chatId, user.id));
    await tg.sendMessage(env, chatId, "Welcome back. I'll stop telling people you're away.", replyParams(message));
    return;
  }
  await storePut(
    env,
    afkKey(chatId, user.id),
    { reason: reason.slice(0, 120), name: displayName(user), username: user.username || "", at: Date.now() },
    7 * 86400
  );
  await tg.sendMessage(
    env,
    chatId,
    reason
      ? `Noted: away (${escapeHtml(reason)}). I'll tell anyone who pings you, and forget it the moment you talk.`
      : "Noted: away. I'll tell anyone who pings you, and forget it the moment you talk.",
    { parse_mode: "HTML", ...replyParams(message) }
  );
}

async function clearAfkIfBack(env, chatId, userId) {
  if (!env || !env.STATE) return;
  const existing = await storeGet(env, afkKey(chatId, userId));
  if (existing) await storeDel(env, afkKey(chatId, userId));
}

async function maybeAfkNotice(message, env, text) {
  if (!env || !env.STATE) return;
  const chatId = message.chat.id;
  const lower = String(text || "").toLowerCase();
  const replyTarget = message.reply_to_message && message.reply_to_message.from ? String(message.reply_to_message.from.id) : "";
  if (!replyTarget && !lower.includes("@")) return;
  const keys = await kvList(env, `afk:${chatId}:`);
  if (!keys.length) return;
  const seen = new Set();
  for (const key of keys) {
    const userId = key.slice(`afk:${chatId}:`.length);
    const record = await storeGet(env, key);
    if (!record) continue;
    const handle = String(record.username || "").toLowerCase();
    const mentioned = replyTarget === userId || (handle && lower.includes(`@${handle}`));
    if (!mentioned || seen.has(userId)) continue;
    seen.add(userId);
    await tg
      .sendMessage(env, chatId, `${escapeHtml(record.name || "That member")} is away${record.reason ? `: ${escapeHtml(record.reason)}` : ""}.`, {
        parse_mode: "HTML",
        reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
      })
      .catch(() => {});
  }
}

async function dropServiceMessage(message, env) {
  const chatId = message.chat.id;
  const settings = await getSettings(env, chatId).catch(() => null);
  if (!settings || !settings.serviceDelete || !settings.serviceDelete.enabled) return;
  await tg.deleteMessage(env, chatId, message.message_id).catch(() => {});
}

async function muteCommand(message, env, args, settings) {
  const chatId = message.chat.id;
  const user = await findTarget(message, env, chatId);
  if (!user) {
    await tg.sendMessage(env, chatId, "Reply to the member's message, or type their id after the command.", replyParams(message));
    return;
  }
  const raw = String(args || "");
  const match = raw.match(/(\d+)\s*(m|min|h|d)\b/i);
  let minutes = Number(settings.escalation.muteMinutes) || 60;
  if (match) {
    const amount = Number(match[1]);
    const unit = match[2].toLowerCase();
    minutes = unit === "h" ? amount * 60 : unit === "d" ? amount * 1440 : amount;
  }
  if (!minutes || minutes < 1) minutes = 60;
  const reason = raw
    .replace(/(\d+)\s*(m|min|h|d)\b/i, "")
    .replace(/\d{4,}/g, "")
    .replace(/@[A-Za-z0-9_]+/g, "")
    .trim();
  const until = Math.floor(Date.now() / 1000) + minutes * 60;
  try {
    await tg.restrictChatMember(env, chatId, user.id, null, until);
    await storePut(
      env,
      `mute:${chatId}:${user.id}`,
      { until, reason: reason.slice(0, 120), name: displayName(user), by: displayName(message.from || {}) },
      Math.max(120, minutes * 60 + 600)
    );
    await tg.sendMessage(
      env,
      chatId,
      `${escapeHtml(displayName(user))} muted for ${minutes} minutes${reason ? ` - ${escapeHtml(reason)}` : ""}. I'll lift it myself when the clock runs out.`,
      { parse_mode: "HTML", ...replyParams(message) }
    );
  } catch {
    await warnRights(env, chatId);
  }
}

async function runMuteSweep(env) {
  const keys = await kvList(env, "mute:");
  if (!keys.length) return;
  const now = Math.floor(Date.now() / 1000);
  for (const key of keys) {
    const record = await storeGet(env, key);
    if (!record) continue;
    if (Number(record.until || 0) > now) continue;
    const parts = key.split(":");
    const chatId = parts[1];
    const userId = parts[2];
    try {
      await tg.unrestrictChatMember(env, chatId, userId);
    } catch {
      /* the member may have left */
    }
    await storeDel(env, key);
    await tg.sendMessage(env, chatId, `${escapeHtml(record.name || "That member")} is unmuted. The clock did the hard work.`, {
      parse_mode: "HTML",
    }).catch(() => {});
  }
}

async function mutesCommand(message, env) {
  const chatId = message.chat.id;
  const keys = await kvList(env, `mute:${chatId}:`);
  if (!keys.length) {
    await tg.sendMessage(env, chatId, "Nobody is muted right now.", replyParams(message));
    return;
  }
  const now = Math.floor(Date.now() / 1000);
  const lines = [];
  for (const key of keys) {
    const record = await storeGet(env, key);
    if (!record) continue;
    const left = Math.max(0, Math.round((Number(record.until || 0) - now) / 60));
    lines.push(`- ${record.name || key.split(":")[2]}: ${left} min left${record.reason ? ` (${record.reason})` : ""}`);
  }
  await tg.sendMessage(env, chatId, `<b>Muted now</b>\n${escapeHtml(lines.join("\n") || "nobody")}`, {
    parse_mode: "HTML",
    ...replyParams(message),
  });
}

async function bansCommand(message, env) {
  const chatId = message.chat.id;
  const keys = await kvList(env, `ban:${chatId}:`);
  if (!keys.length) {
    await tg.sendMessage(env, chatId, "No bans recorded. Either the group is peaceful or they left before I noticed.", replyParams(message));
    return;
  }
  const lines = [];
  for (const key of keys.slice(-30)) {
    const record = await storeGet(env, key);
    if (!record) continue;
    const when = record.at ? new Date(record.at).toISOString().slice(0, 10) : "unknown";
    lines.push(`- ${record.name || key.split(":")[2]} (${when})${record.reason ? ` - ${record.reason}` : ""}`);
  }
  await tg.sendMessage(env, chatId, `<b>Bans I recorded</b>\n${escapeHtml(lines.join("\n"))}`, {
    parse_mode: "HTML",
    ...replyParams(message),
  });
}

async function purgeCommand(message, env, args) {
  const chatId = message.chat.id;
  const target = message.reply_to_message && message.reply_to_message.from;
  const match = String(args || "").match(/^user\s+(\d+)$/i);
  if (!target || !match) {
    await tg.sendMessage(env, chatId, "Reply to the member's message and write: purge user 20", replyParams(message));
    return;
  }
  const count = Math.min(100, Math.max(1, Number(match[1])));
  await tg.sendMessage(
    env,
    chatId,
    `Delete the last ${count} messages from ${escapeHtml(displayName(target))}? Telegram will refuse anything older than 48 hours.`,
    {
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [[{ text: `Yes, purge ${count}`, callback_data: `pr:${target.id}:${count}` }, { text: "Cancel", callback_data: "pr:no" }]],
      },
    }
  );
}

async function dashboardCommand(message, env, settings) {
  const chatId = message.chat.id;
  let members = "unknown";
  try {
    members = String(await tg.getChatMemberCount(env, chatId));
  } catch {
    members = "unknown";
  }
  const log = await readLog(env, chatId, 500);
  const dayStart = new Date();
  dayStart.setHours(0, 0, 0, 0);
  const today = log.filter((entry) => Number(entry.ts) >= dayStart.getTime());
  const counts = new Map();
  for (const entry of today) {
    const key = entry.name || String(entry.userId);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
  let joins = 0;
  try {
    for (const key of await kvList(env, `join:${chatId}:`)) joins += Number((await env.STATE.get(key)) || 0);
  } catch {
    joins = 0;
  }
  const reports = Number((await storeGet(env, `reports:${chatId}`)) || 0);
  const active = [];
  if (settings.welcome.enabled) active.push("welcome");
  if (settings.antilink.enabled) active.push("anti-link");
  if (settings.antispam.enabled) active.push(`anti-spam${settings.antispam.ai === false ? "" : " + AI check"}`);
  if (settings.anticaps.enabled) active.push("anti-caps");
  if (settings.antiforward.enabled !== false) active.push("anti-forward");
  if (settings.raid.enabled !== false) active.push(`anti-raid ${settings.raid.threshold || 20}/min`);
  if (settings.captcha.enabled) active.push("captcha");
  if ((settings.feed.channels || []).length) active.push(`feed x${settings.feed.channels.length}`);
  if (settings.digest.enabled) active.push(`digest ${settings.digest.time}`);
  if (settings.voice.enabled) active.push("transcription");
  if (settings.tts.enabled) active.push("voice replies");
  if ((settings.filters.items || []).length) active.push(`${settings.filters.items.length} auto-replies`);
  if ((settings.notes.items || []).length) active.push(`${settings.notes.items.length} notes`);
  if (settings.raid.locked) active.push("LOCKED");
  const lines = [
    "<b>Dashboard</b>",
    `Members: ${members}`,
    `Messages today: ${today.length}`,
    `New members this week: ${joins}`,
    `Reports today: ${reports}`,
    "",
    "<b>Top posters today</b>",
    ...(top.length ? top.map(([name, n], i) => `${i + 1}. ${escapeHtml(name)} - ${n}`) : ["no messages yet"]),
    "",
    `<b>On now</b>: ${escapeHtml(active.join(", ") || "nothing")}`,
  ];
  await tg.sendMessage(env, chatId, lines.join("\n"), { parse_mode: "HTML", ...replyParams(message) });
}

async function settingsExport(message, env, settings) {
  const chatId = message.chat.id;
  const body = JSON.stringify(settings);
  await tg.sendMessage(env, chatId, `<b>Settings export</b>\n<pre>${escapeHtml(body)}</pre>`, {
    parse_mode: "HTML",
    ...replyParams(message),
  });
}

async function settingsImport(message, env, args) {
  const chatId = message.chat.id;
  const raw = String(args || "").replace(/^import\s*/i, "").trim();
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    await tg.sendMessage(env, chatId, "Send the JSON from settings export, right after the word import.", replyParams(message));
    return;
  }
  const clean = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, key)) clean[key] = value;
  }
  if (!Object.keys(clean).length) {
    await tg.sendMessage(env, chatId, "Nothing in that JSON looks like a group setting. Try an export from a group that works.", replyParams(message));
    return;
  }
  await saveSettings(env, chatId, clean);
  await tg.sendMessage(env, chatId, `Imported: ${Object.keys(clean).join(", ")}. Check /settings before you trust it.`, replyParams(message));
}

async function toggleCommand(message, env, args, settings, section, label) {
  const chatId = message.chat.id;
  const value = String(args || "").trim().toLowerCase();
  const current =
    section === "rulesGate" ? Boolean(settings.rules && settings.rules.gate) : Boolean(settings[section] && settings[section].enabled);
  if (value !== "on" && value !== "off") {
    await tg.sendMessage(env, chatId, `${label}: ${current ? "on" : "off"}\nSwitch it with on or off.`, replyParams(message));
    return;
  }
  const enabled = value === "on";
  if (section === "rulesGate") {
    if (enabled && !(settings.rules && settings.rules.text)) {
      await tg.sendMessage(env, chatId, "Write the rules first with setrules, then switch the gate on.", replyParams(message));
      return;
    }
    await saveSettings(env, chatId, { rules: { gate: enabled } });
  } else {
    await saveSettings(env, chatId, { [section]: { enabled } });
  }
  await tg.sendMessage(env, chatId, `${label}: ${enabled ? "on" : "off"}.`, replyParams(message));
}

// --- Astraea's voice ---------------------------------------------------------

async function sendTts(env, chatId, text, options = {}) {
  const lang = options.lang || "en";
  const caption = options.caption;
  // A pre-rendered clip first: free, instant, and a natural voice.
  try {
    const clip = await voiceClip(env, lang, text);
    if (clip) {
      try {
        await tg.sendVoice(env, chatId, clip.bytes, {
          filename: "astraea.ogg",
          mimeType: "audio/ogg",
          caption,
          replyTo: options.replyTo,
        });
        console.log(JSON.stringify({ evt: "tts.served", path: "clip", lang, hash: clip.hash, bytes: clip.bytes.length }));
        return "clip";
      } catch (err) {
        console.error(
          JSON.stringify({
            evt: "tts.clip_failed",
            lang,
            hash: clip.hash,
            error: String((err && err.body) || (err && err.message) || "").slice(0, 160),
          }),
        );
      }
    }
  } catch (err) {
    console.error(JSON.stringify({ evt: "tts.clip_error", error: String((err && err.message) || err).slice(0, 160) }));
  }
  let audio = null;
  try {
    audio = await synthesize(env, { text, format: "voice", speaker: options.speaker, lang });
  } catch (err) {
    console.error("tts failed", String((err && err.body) || (err && err.message) || "").slice(0, 160));
    return false;
  }
  // A voice bubble first, whatever the container: Telegram takes mp3 here too.
  // If it refuses, the same bytes go out as an audio file.
  try {
    await tg.sendVoice(env, chatId, audio.bytes, {
      filename: /ogg|opus/i.test(audio.mimeType || "") ? "astraea.ogg" : "astraea.mp3",
      mimeType: audio.mimeType || "audio/mpeg",
      caption,
      replyTo: options.replyTo,
    });
    console.log(JSON.stringify({ evt: "tts.served", path: "live", lang, model: audio.model, bytes: audio.bytes.length }));
    return "voice";
  } catch (err) {
    console.error("sendVoice refused the audio", String((err && err.body) || (err && err.message) || "").slice(0, 160));
  }
  try {
    await tg.sendAudio(env, chatId, audio.bytes, {
      filename: "astraea.mp3",
      mimeType: "audio/mpeg",
      title: "Astraea",
      caption,
      replyTo: options.replyTo,
    });
    console.log(`tts ${audio.model} -> audio (${audio.bytes.length} bytes)`);
    return "audio";
  } catch (err) {
    console.error("tts send failed", String((err && err.body) || (err && err.message) || "").slice(0, 160));
    return false;
  }
}

async function ttsCommand(message, env, args, settings) {
  const chatId = message.chat.id;
  const parts = String(args || "").trim().split(/\s+/).filter(Boolean);
  const sub = (parts[0] || "").toLowerCase();
  const value = (parts[1] || "").toLowerCase();

  if (sub === "on" || sub === "off") {
    await saveSettings(env, chatId, { tts: { enabled: sub === "on" } });
    await tg.sendMessage(
      env,
      chatId,
      sub === "on" ? "Voice on. Try: say good morning, everyone." : "Voice off. I'll go back to typing.",
      replyParams(message)
    );
    return;
  }
  if (sub === "voice" || sub === "speaker") {
    const name = (parts[1] || "").toLowerCase();
    if (!name) {
      await tg.sendMessage(
        env,
        chatId,
        `Voice: ${(settings.tts && settings.tts.voice) || "default"}\nUse: tts voice en-US-AriaNeural (or any Microsoft neural voice such as ar-EG-SalmaNeural, en-GB-SoniaNeural, en-US-JennyNeural)`,
        replyParams(message)
      );
      return;
    }
    const edgeName = /^[a-z]{2,3}-[a-z]{2}-[a-z]+neural$/i.test(parts[1] || "");
    if (!/^[a-z]{3,20}$/.test(name) && !edgeName) {
      await tg.sendMessage(env, chatId, "That is not a voice name. Try: tts voice cora", replyParams(message));
      return;
    }
    await saveSettings(env, chatId, { tts: { voice: name } });
    await tg.sendMessage(env, chatId, `Voice set to ${name}. Say something and hear it.`, replyParams(message));
    return;
  }
  if (sub === "auto") {
    if (value !== "on" && value !== "off") {
      await tg.sendMessage(env, chatId, `Scheduled announcements as audio: ${settings.tts.auto ? "on" : "off"}\nUse: tts auto on|off`, replyParams(message));
      return;
    }
    await saveSettings(env, chatId, { tts: { auto: value === "on" } });
    await tg.sendMessage(
      env,
      chatId,
      value === "on" ? "Scheduled announcements will also go out as audio." : "Scheduled announcements stay text only.",
      replyParams(message)
    );
    return;
  }
  const ann = settings.voiceAnnounce || {};
  await tg.sendMessage(
    env,
    chatId,
    [
      `Text to speech: ${settings.tts.enabled ? "on" : "off"}`,
      `Announcements as audio: ${settings.tts.auto ? "on" : "off"}`,
      `Recurring voice note: ${ann.time ? `${ann.time} UTC - ${ann.text.slice(0, 60)}` : "none"}`,
      `Route: Cloudflare Workers AI ${ttsAvailable(env) ? "(bound)" : "(not bound)"}`,
      "",
      "tts on | tts off | tts auto on|off | say text | voice every 09:00 text | voice every off",
    ].join("\n"),
    replyParams(message)
  );
}

async function sayCommand(message, env, args, settings) {
  const chatId = message.chat.id;
  const text = String(args || "").trim();
  if (!text) {
    await tg.sendMessage(env, chatId, "Say what? Try: say good morning, everyone.", replyParams(message));
    return;
  }
  if (!settings.tts.enabled) {
    await tg.sendMessage(env, chatId, "My voice is switched off here. Admins: tts on", replyParams(message));
    return;
  }
  const wait = cooling(`say:${chatId}`, 5000);
  if (wait) {
    await tg.sendMessage(env, chatId, `One at a time - give me ${wait}s.`, replyParams(message));
    return;
  }
  const mode = await sendTts(env, chatId, text.slice(0, 500), { replyTo: message.message_id, speaker: settings.tts.voice, lang: langOf(settings) });
  if (!mode) {
    await tg.sendMessage(
      env,
      chatId,
      "My voice box is not cooperating: the Workers AI binding is missing or the model said no. The text still works.",
      replyParams(message)
    );
  }
}

async function notifyCommand(message, env, args, isGroup) {
  const chatId = message.chat.id;
  const user = message.from || {};
  if (isGroup) {
    await tg.sendMessage(env, chatId, "Voice DMs are switched on from our private chat: open me there and send notify on.", replyParams(message));
    return;
  }
  const value = String(args || "").trim().toLowerCase();
  if (value === "on") {
    await storePut(env, `notify:${chatId}`, { at: Date.now(), name: displayName(user) });
    await tg.sendMessage(env, chatId, "Voice DMs on. I'll only send announcements, and notify off stops them for good.");
    return;
  }
  if (value === "off") {
    await storeDel(env, `notify:${chatId}`);
    await tg.sendMessage(env, chatId, "Voice DMs off. Quiet from me.");
    return;
  }
  const record = await storeGet(env, `notify:${chatId}`);
  await tg.sendMessage(env, chatId, `Voice DMs are ${record ? "on" : "off"}.\nnotify on | notify off`);
}

async function dmVoice(env, bytes, caption, budget) {
  if (budget <= 0) return 0;
  const keys = await kvList(env, "notify:");
  let sent = 0;
  for (const key of keys) {
    if (sent >= budget) break;
    const chatId = key.slice("notify:".length);
    try {
      await tg.sendAudio(env, chatId, bytes, {
        filename: "astraea.mp3",
        mimeType: "audio/mpeg",
        title: "Astraea",
        caption: String(caption || "").slice(0, 200),
      });
      sent += 1;
    } catch (err) {
      const detail = String((err && err.body) || (err && err.message) || "");
      if (/blocked|kicked|chat not found|deactivated|not a member|chat_id is empty/i.test(detail)) await storeDel(env, key);
    }
    await sleep(60);
  }
  return budget - sent;
}

async function runVoiceAnnouncements(env) {
  const keys = await kvList(env, "g:");
  if (!keys.length) return;
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  const hhmm = `${String(now.getUTCHours()).padStart(2, "0")}:${String(now.getUTCMinutes()).padStart(2, "0")}`;
  let dmBudget = 25;
  for (const key of keys) {
    const chatId = key.slice(2);
    const settings = await getSettings(env, chatId).catch(() => null);
    const ann = settings && settings.voiceAnnounce;
    if (!ann || !ann.time || !ann.text || ann.time !== hhmm || ann.lastRun === today) continue;
    if (!settings.tts || !settings.tts.enabled) continue;
    const spoken = await sendTts(env, chatId, ann.text, { caption: ann.text.slice(0, 200), speaker: settings.tts.voice, lang: langOf(settings) });
    if (spoken) {
      try {
        const mp3 = await synthesize(env, { text: ann.text, format: "audio", lang: langOf(settings) });
        dmBudget = await dmVoice(env, mp3.bytes, ann.text, dmBudget);
      } catch (err) {
        console.error("voice announcement dm tts failed", String((err && err.message) || err).slice(0, 140));
      }
    }
    await saveSettings(env, chatId, { voiceAnnounce: { lastRun: today } });
  }
}


// --- owner and group extras ---------------------------------------------------

function isOwner(env, message) {
  const owner = String((env && env.OWNER_CHAT) || "");
  return Boolean(owner) && String((message.from || {}).id) === owner && message.chat.type === "private";
}

// Maintenance is one KV flag, read at most once a minute per isolate.
const maintMemo = { at: 0, on: false };
async function maintenanceOn(env) {
  if (Date.now() - maintMemo.at < 60000) return maintMemo.on;
  const stored = await storeGet(env, "maint").catch(() => null);
  maintMemo.at = Date.now();
  maintMemo.on = Boolean(stored && stored.on);
  return maintMemo.on;
}

// Membership in the required channel, remembered for five minutes. An error
// counts as a member: a flaky check must never mute a whole group.
const fsubMemo = new Map();
async function inRequiredChannel(env, channel, userId) {
  const key = `${channel}:${userId}`;
  const hit = fsubMemo.get(key);
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.ok;
  let ok = true;
  try {
    const member = await tg.getChatMember(env, channel, userId);
    ok = Boolean(member) && !/^(left|kicked)$/.test(String(member.status || ""));
  } catch {
    return true;
  }
  if (fsubMemo.size > 2000) fsubMemo.clear();
  fsubMemo.set(key, { at: Date.now(), ok });
  return ok;
}


// --- Akinator -----------------------------------------------------------------
// A local bank (akinator.js) and local questions: no AI, so the game works the
// same when every free limit is spent. One KV key per chat, gone after half an
// hour idle.

const akiKey = (chatId) => `aki:${chatId}`;

const AKI_QUESTIONS = {
  animal: "Is it a living animal?",
  plant: "Is it a plant?",
  food: "Can you eat it?",
  drink: "Is it something you drink?",
  electronic: "Does it use electricity?",
  vehicle: "Is it used to travel from place to place?",
  furniture: "Is it a piece of furniture?",
  clothing: "Is it something you wear?",
  tool: "Is it a tool?",
  place: "Is it a building or a place?",
  natural: "Does it exist in nature without people making it?",
  flies: "Can it fly?",
  wheels: "Does it have wheels?",
  legs: "Does it have legs?",
  water: "Is it found in water?",
  kitchen: "Would you find it in a kitchen?",
  pocket: "Can it fit in your pocket?",
  daily: "Do most people use it every day?",
  sound: "Does it make a sound?",
  hot: "Is it usually hot?",
};

async function akinatorLoad(env, chatId) {
  const game = (await storeGet(env, akiKey(chatId))) || null;
  return game && !akinator.isStale(game) ? game : null;
}

async function akinatorSave(env, chatId, game) {
  await storePut(env, akiKey(chatId), game, 1800);
}

async function akinatorClear(env, chatId) {
  // Delete the key: a stored null can still be read back as a live table.
  await storeDel(env, akiKey(chatId)).catch(() => {});
}

function akiKeyboard(guessing) {
  const row = [{ text: "Yes", callback_data: "ak:y" }, { text: "No", callback_data: "ak:n" }];
  if (!guessing) row.push({ text: "Maybe", callback_data: "ak:m" });
  return [row, [{ text: "Stop", callback_data: "ak:stop" }]];
}

function akiQuestion(tag, game) {
  return `<b>Akinator</b>\nQuestion ${game.asked.length + 1}\n${AKI_QUESTIONS[tag] || ""}`;
}

async function akiAfter(env, chatId, game, out, lang) {
  if (out.done === "lost") {
    await akinatorClear(env, chatId);
    return { text: "I give up, you win. Start again with akinator." };
  }
  if (out.done === "guess") {
    game.tag = null;
    await akinatorSave(env, chatId, game);
    return { text: `<b>Akinator</b>\nI think it is ${escapeHtml(akinator.nameFor(out.id, lang))}. Am I right?`, buttons: akiKeyboard(true) };
  }
  game.tag = out.tag;
  await akinatorSave(env, chatId, game);
  return { text: akiQuestion(out.tag, game), buttons: akiKeyboard(false) };
}

async function akinatorAct(env, chatId, lang, action) {
  let game = await akinatorLoad(env, chatId);

  if (action === "new") {
    game = akinator.createGame();
    const tag = akinator.nextQuestion(game);
    game.tag = tag;
    await akinatorSave(env, chatId, game);
    return {
      text: `Think of something: an animal, a thing, a place, food. I will ask yes or no questions.\n${akiQuestion(tag, game)}`,
      buttons: akiKeyboard(false),
    };
  }
  if (!game) return { alert: "No Akinator game here yet. Start one with akinator." };
  if (action === "stop") {
    await akinatorClear(env, chatId);
    return { text: "Akinator closed." };
  }
  if (action === "yes" || action === "no" || action === "maybe") {
    if (!game.tag) {
      if (action === "yes") {
        const id = game.guess;
        await akinatorClear(env, chatId);
        return { text: `I win. It was ${escapeHtml(akinator.nameFor(id, lang))}. Play again with akinator.` };
      }
      if (action === "maybe") return { alert: "It is yes or no at this point." };
      return akiAfter(env, chatId, game, akinator.wrong(game), lang);
    }
    return akiAfter(env, chatId, game, akinator.answer(game, game.tag, action), lang);
  }
  return { alert: "Unknown Akinator move." };
}

async function akinatorCommand(message, env, args) {
  const chatId = message.chat.id;
  const lang = await chatLang(env, chatId);
  const word = String(args || "").trim();
  const first = word.split(/\s+/)[0].toLowerCase();
  if (word && !/^(stop|status)$/.test(first)) return;
  if (first === "status") {
    const game = await akinatorLoad(env, chatId);
    if (!game) {
      await tg.sendMessage(env, chatId, "No Akinator game here yet. Start one with akinator.", replyParams(message));
      return;
    }
    const text = game.tag ? akiQuestion(game.tag, game) : `<b>Akinator</b>\nI think it is ${escapeHtml(akinator.nameFor(game.guess, lang))}. Am I right?`;
    await tg.sendMessage(env, chatId, text, { parse_mode: "HTML", reply_markup: { inline_keyboard: akiKeyboard(!game.tag) } });
    return;
  }
  const out = await akinatorAct(env, chatId, lang, first === "stop" ? "stop" : "new");
  if (out.text) {
    await tg.sendMessage(env, chatId, out.text, { parse_mode: "HTML", reply_markup: out.buttons ? { inline_keyboard: out.buttons } : undefined });
  } else if (out.alert) {
    await tg.sendMessage(env, chatId, out.alert, replyParams(message));
  }
}

// --- Mafia --------------------------------------------------------------------
// Local rules (mafia.js). Every secret stays private: a role is chosen with a
// button and answered with an alert only the presser sees, so the group never
// learns who the mafia is. One KV key per chat, gone after half an hour idle.

const mafiaKey = (chatId) => `maf:${chatId}`;

async function mafiaLoad(env, chatId) {
  const game = (await storeGet(env, mafiaKey(chatId))) || null;
  return game && !mafia.isStale(game) ? game : null;
}

async function mafiaSave(env, chatId, game) {
  await storePut(env, mafiaKey(chatId), game, 1800);
}

async function mafiaClear(env, chatId) {
  // Delete the key: a stored null can still be read back as a live table.
  await storeDel(env, mafiaKey(chatId)).catch(() => {});
}

function roleSentence(role) {
  if (role === "mafia") return "They were the mafia.";
  if (role === "doctor") return "They were the doctor.";
  if (role === "detective") return "They were the detective.";
  return "They were a villager.";
}

function mafiaTable(game) {
  if (game.phase === "lobby") {
    const names = game.players.map((p) => escapeHtml(p.name)).join(", ");
    return [
      boldTitle("Mafia"),
      STYLE_RULE,
      deco(EMOJI.players, `Players (${game.players.length}): ${names}`),
      deco(EMOJI.join, `Needs 4 to 10 players. Tap Join, then Start.`),
    ].join("\n");
  }
  const living = mafia.alive(game).map((p) => escapeHtml(p.name)).join(", ");
  const count = mafia.alive(game).length;
  if (game.phase === "night") {
    return `<b>Night ${game.round}</b>\nAlive (${count}): ${living}\nMafia: 🔪 · doctor: 💉 · detective: 🔍. Tap your own row, nobody else sees it.`;
  }
  return `<b>Vote ${game.round}</b>\nAlive (${count}): ${living}\nTap a name to vote. Everyone alive votes once.`;
}

function mafiaButtons(game) {
  if (game.phase === "lobby") {
    return [[{ text: "Join", callback_data: "mf:join" }, { text: "Start", callback_data: "mf:start" }]];
  }
  const rows = [];
  if (game.phase === "night") {
    for (const p of mafia.alive(game)) {
      rows.push([
        { text: `🔪 ${p.name}`, callback_data: `mf:k:${p.id}` },
        { text: `💉 ${p.name}`, callback_data: `mf:d:${p.id}` },
        { text: `🔍 ${p.name}`, callback_data: `mf:x:${p.id}` },
      ]);
    }
  } else {
    for (const p of mafia.alive(game)) rows.push([{ text: p.name, callback_data: `mf:v:${p.id}` }]);
  }
  rows.push([{ text: "My role", callback_data: "mf:role" }, { text: "Stop", callback_data: "mf:stop" }]);
  return rows;
}

async function mafiaMorning(env, chatId, game) {
  const out = mafia.resolveNight(game);
  const win = mafia.winner(game);
  const lines = [];
  if (out.saved) lines.push("Morning. The doctor saved the target, so nobody died.");
  else if (out.victim) lines.push(`Morning. ${escapeHtml(out.victim.name)} was killed.`, roleSentence(out.victim.role));
  else lines.push("Morning. Nobody died.");
  if (win) {
    game.phase = "done";
    await mafiaClear(env, chatId);
    lines.push(win === "mafia" ? "The mafia wins." : "The villagers win.");
    return { text: lines.join("\n") };
  }
  await mafiaSave(env, chatId, game);
  lines.push(mafiaTable(game));
  return { text: lines.join("\n"), buttons: mafiaButtons(game) };
}

async function mafiaAfterVote(env, chatId, game) {
  const out = mafia.tally(game);
  const win = mafia.winner(game);
  const lines = [];
  if (out.tie) lines.push("The vote was tied, so nobody left the table.");
  else if (out.out) lines.push(`${escapeHtml(out.out.name)} was voted out.`, roleSentence(out.out.role));
  else lines.push("Nobody was voted out.");
  if (win) {
    game.phase = "done";
    await mafiaClear(env, chatId);
    lines.push(win === "mafia" ? "The mafia wins." : "The villagers win.");
    return { text: lines.join("\n") };
  }
  await mafiaSave(env, chatId, game);
  lines.push(mafiaTable(game));
  return { text: lines.join("\n"), buttons: mafiaButtons(game) };
}

async function mafiaAct(env, chatId, user, action, arg) {
  const me = { id: user.id, name: displayName(user) };
  let game = await mafiaLoad(env, chatId);

  if (action === "new") {
    if (game && game.phase !== "done") action = "join";
    else {
      game = mafia.createGame(me);
      await mafiaSave(env, chatId, game);
      return { text: mafiaTable(game), buttons: mafiaButtons(game) };
    }
  }
  if (!game) return { alert: "No Mafia game here yet. Start one with mafia." };

  if (action === "join") {
    const out = mafia.join(game, me);
    if (out.err === "started") return { alert: "The game already started." };
    if (out.err === "full") return { alert: "The table is full." };
    if (out.err === "joined") return { text: mafiaTable(game), buttons: mafiaButtons(game) };
    await mafiaSave(env, chatId, game);
    return { text: mafiaTable(game), buttons: mafiaButtons(game) };
  }
  if (action === "start") {
    if (String(game.host) !== String(me.id)) return { alert: "Only the player who opened the table can start it." };
    const out = mafia.start(game);
    if (out.err === "few") return { alert: "You need at least 4 players." };
    if (out.err) return { alert: "The game already started." };
    await mafiaSave(env, chatId, game);
    return { text: `${mafiaTable(game)}\nEveryone: tap My role to learn your part.`, buttons: mafiaButtons(game) };
  }
  if (action === "role") {
    const player = mafia.playerOf(game, me.id);
    if (!player) return { alert: "You are not in this game." };
    if (game.phase === "lobby") return { alert: "The game has not started yet." };
    const mine =
      player.role === "mafia"
        ? "You are the mafia."
        : player.role === "doctor"
          ? "You are the doctor."
          : player.role === "detective"
            ? "You are the detective."
            : "You are a villager.";
    const mates =
      player.role === "mafia"
        ? game.players.filter((q) => q.role === "mafia" && String(q.id) !== String(player.id)).map((q) => q.name)
        : [];
    return { alert: (mates.length ? `${mine}\nYour partner: ${mates.join(", ")}` : mine).slice(0, 190) };
  }
  if (action === "status") return { text: mafiaTable(game), buttons: mafiaButtons(game) };
  if (action === "stop") {
    const isHost = String(game.host) === String(me.id);
    if (!isHost && !user.isAdmin) return { alert: "Only the host or an admin can close the table." };
    await mafiaClear(env, chatId);
    return { text: "Mafia closed." };
  }
  if (action === "leave") {
    const out = mafia.leave(game, me.id);
    if (out.err) return { alert: "You are not in this game." };
    if (out.closed) {
      await mafiaClear(env, chatId);
      return { text: "Mafia closed: not enough players left." };
    }
    await mafiaSave(env, chatId, game);
    return { text: `${escapeHtml(me.name)} left the table.\n${mafiaTable(game)}`, buttons: mafiaButtons(game) };
  }
  if (action === "kill" || action === "save" || action === "check") {
    const kind = action === "kill" ? "k" : action === "save" ? "d" : "x";
    const out = mafia.nightAct(game, me.id, kind, arg);
    if (out.err === "phase") return { alert: "That move is not open now." };
    if (out.err === "absent") return { alert: "You are not in this game." };
    if (out.err === "dead") return { alert: "You are out of the game." };
    if (out.err === "role") {
      if (out.role === "mafia") return { alert: "You are not the mafia." };
      if (out.role === "doctor") return { alert: "You are not the doctor." };
      return { alert: "You are not the detective." };
    }
    if (out.err === "target") return { alert: "Pick a player who is still alive." };
    if (out.err === "self") return { alert: "You cannot pick yourself." };
    if (out.err === "done") return { alert: "You already chose tonight." };
    const alert =
      kind === "k"
        ? `${out.target.name} will be visited tonight.`
        : kind === "d"
          ? `You will protect ${out.target.name} tonight.`
          : out.target.role === "mafia"
            ? `${out.target.name} is the mafia.`
            : `${out.target.name} is not the mafia.`;
    if (!out.ready) {
      await mafiaSave(env, chatId, game);
      return { alert };
    }
    const after = await mafiaMorning(env, chatId, game);
    return { alert, ...after };
  }
  if (action === "vote") {
    const out = mafia.vote(game, me.id, arg);
    if (out.err === "phase") return { alert: "The vote is not open now." };
    if (out.err === "absent") return { alert: "You are not in this game." };
    if (out.err === "dead") return { alert: "You are out of the game." };
    if (out.err === "target") return { alert: "Pick a player who is still alive." };
    if (out.err === "done") return { alert: "You already voted." };
    const alert = `Vote counted for ${out.target.name}.`;
    if (!out.ready) {
      await mafiaSave(env, chatId, game);
      return { alert };
    }
    const after = await mafiaAfterVote(env, chatId, game);
    return { alert, ...after };
  }
  return { alert: "Unknown Mafia command." };
}

async function mafiaCommand(message, env, args) {
  const chatId = message.chat.id;
  if (message.chat.type !== "group" && message.chat.type !== "supergroup") {
    await tg.sendMessage(env, chatId, "Mafia needs a group with at least four players.", replyParams(message));
    return;
  }
  const word = String(args || "").trim();
  const first = word.split(/\s+/)[0].toLowerCase();
  // Plain chat that merely starts with the word is not a command.
  if (word && !/^(start|join|stop|status|leave)\b/i.test(word)) return;
  let action = "new";
  if (/^(start|join|stop|status|leave)$/.test(first)) action = first;
  let isAdmin = false;
  if (action === "stop") isAdmin = await requireAdmin(message, env).catch(() => false);
  const out = await mafiaAct(env, chatId, { ...(message.from || {}), isAdmin }, action, "");
  if (out.text) {
    await tg.sendMessage(env, chatId, out.text, { parse_mode: "HTML", reply_markup: out.buttons ? { inline_keyboard: out.buttons } : undefined });
  } else if (out.alert) {
    await tg.sendMessage(env, chatId, out.alert, replyParams(message));
  }
}

// --- Uno ----------------------------------------------------------------------
// Local rules (uno.js), one KV key per chat that expires after half an hour of
// silence, so an abandoned table can never lock a chat. No AI anywhere.

const unoKey = (chatId) => `uno:${chatId}`;

async function unoLoad(env, chatId) {
  const game = (await storeGet(env, unoKey(chatId))) || null;
  return game && !uno.isStale(game) ? game : null;
}

async function unoSave(env, chatId, game) {
  await storePut(env, unoKey(chatId), game, 1800);
}

async function unoClear(env, chatId) {
  // Delete the key: a stored null can still be read back as a live table.
  await storeDel(env, unoKey(chatId)).catch(() => {});
}

function unoButtons(game) {
  if (game.phase === "lobby") return [[{ text: "Join", callback_data: "uno:join" }, { text: "Start", callback_data: "uno:start" }]];
  return [[{ text: "My hand", callback_data: "uno:hand" }, { text: "Draw a card", callback_data: "uno:draw" }]];
}

function unoTable(game) {
  const names = game.players.map((p) => escapeHtml(p.name));
  if (game.phase === "lobby") {
    return [
      boldTitle("Uno"),
      STYLE_RULE,
      deco(EMOJI.players, `Players (${names.length}): ${names.join(", ")}`),
      deco(EMOJI.join, `Waiting for 2 to ${uno.MAX_PLAYERS} players. Tap Join, then Start.`),
    ].join("\n");
  }
  const counts = game.players.map((p) => `${escapeHtml(p.name)} ${p.hand.length}`).join(" · ");
  return `<b>Uno</b>\nTop card: ${uno.label(game.top)} (${uno.colorEmoji(game.color)})\nCards: ${counts}\nPlaying now: <b>${escapeHtml(uno.current(game).name)}</b>\nPlay with: uno play 3 (the card number from My hand). Wilds need a colour: uno play 3 red`;
}

// One entry point for the command and the buttons. Returns what to say in the
// chat and, for hand and refusals, a private alert text.
async function unoAct(env, chatId, user, action, arg) {
  const me = { id: user.id, name: displayName(user) };
  let game = await unoLoad(env, chatId);

  if (action === "new") {
    if (game && game.phase === "play") return { alert: "A game is already running here. Use uno status." };
    if (!game || game.phase === "done") {
      game = uno.createGame(me);
      await unoSave(env, chatId, game);
      return { text: unoTable(game), buttons: unoButtons(game) };
    }
    action = "join";
  }
  if (!game) return { alert: "No Uno game here yet. Start one with uno." };

  if (action === "join") {
    const out = uno.join(game, me);
    if (out.err === "started") return { alert: "The game already started." };
    if (out.err === "joined") return { text: unoTable(game), buttons: unoButtons(game) };
    if (out.err === "full") return { alert: "The table is full." };
    await unoSave(env, chatId, game);
    return { text: unoTable(game), buttons: unoButtons(game) };
  }
  if (action === "start") {
    if (String(game.host) !== String(me.id)) return { alert: "Only the player who opened the table can start it." };
    const out = uno.start(game);
    if (out.err === "few") return { alert: "You need at least 2 players." };
    if (out.err) return { alert: "The game already started." };
    await unoSave(env, chatId, game);
    return { text: `${unoTable(game)}\nEveryone: tap My hand to see your cards.`, buttons: unoButtons(game) };
  }
  if (action === "status") return { text: unoTable(game), buttons: unoButtons(game) };
  if (action === "hand") {
    const player = game.players.find((p) => String(p.id) === String(me.id));
    if (!player) return { alert: "You are not in this game." };
    if (game.phase === "lobby") return { alert: "The game has not started yet." };
    return { alert: uno.handText(player).slice(0, 195) };
  }
  if (action === "stop" || action === "leave") {
    const isHost = String(game.host) === String(me.id);
    if (action === "stop" && !isHost && !user.isAdmin) return { alert: "Only the host or an admin can close the table." };
    if (action === "leave") {
      const out = uno.leave(game, me.id);
      if (out.err) return { alert: "You are not in this game." };
      if (out.closed || !game.players.length) {
        await unoClear(env, chatId);
        return { text: "Uno closed: not enough players left." };
      }
      await unoSave(env, chatId, game);
      return { text: `${escapeHtml(me.name)} left the table.\n${unoTable(game)}`, buttons: unoButtons(game) };
    }
    await unoClear(env, chatId);
    return { text: "Uno closed." };
  }
  if (action === "draw") {
    const out = uno.drawTurn(game, me.id);
    if (out.err === "idle") return { alert: "The game has not started." };
    if (out.err === "turn") return { alert: "Not your turn." };
    await unoSave(env, chatId, game);
    return { text: `${escapeHtml(me.name)} drew a card. Now: <b>${escapeHtml(out.next.name)}</b>\n${unoTable(game)}`, buttons: unoButtons(game), alert: out.card ? `You drew ${uno.label(out.card)}` : undefined };
  }
  if (action === "play") {
    const parts = String(arg || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
    const idx = Number(parts[0]);
    const colour = uno.COLOR_WORDS[parts[1] || ""];
    const out = uno.play(game, me.id, idx, colour);
    if (out.err === "idle") return { alert: "The game has not started." };
    if (out.err === "turn") return { alert: "Not your turn." };
    if (out.err === "card") return { alert: "No card with that number. Tap My hand." };
    if (out.err === "nomatch") return { alert: `${uno.label(out.card)} does not match ${uno.label(game.top)} (${uno.colorEmoji(game.color)}).` };
    if (out.err === "color") return { alert: "Pick a colour: uno play 3 red, yellow, green or blue." };
    if (out.winner) {
      await unoClear(env, chatId);
      return { text: `${escapeHtml(me.name)} played ${uno.label(out.card)} and wins Uno! 🎉`, winner: me };
    }
    await unoSave(env, chatId, game);
    const lines = [`${escapeHtml(me.name)} played ${uno.label(out.card)}${out.card[0] === "W" ? ` and chose ${uno.colorEmoji(out.color)}` : ""}.`];
    if (out.uno) lines.push("UNO! One card left.");
    if (out.effect === "draw2" || out.effect === "draw4") lines.push(`${escapeHtml(out.victim.name)} draws ${out.effect === "draw2" ? 2 : 4} and loses the turn.`);
    if (out.effect === "skip") lines.push(`${escapeHtml(out.victim.name)} is skipped.`);
    if (out.effect === "reverse") lines.push("Direction reversed.");
    lines.push(unoTable(game));
    return { text: lines.join("\n"), buttons: unoButtons(game) };
  }
  return { alert: "Unknown Uno command." };
}

async function unoCommand(message, env, args) {
  const chatId = message.chat.id;
  if (message.chat.type !== "group" && message.chat.type !== "supergroup") {
    await tg.sendMessage(env, chatId, "Uno needs a group with at least two players.", replyParams(message));
    return;
  }
  const word = String(args || "").trim();
  const first = word.split(/\s+/)[0].toLowerCase();
  let action = "new";
  let arg = "";
  // Plain chat that merely starts with the word is not a command.
  if (word && !/^(start|join|draw|hand|status|stop|leave|play|\d+)\b/i.test(word)) return;
  if (/^(start|join|draw|hand|status|stop|leave)$/.test(first)) action = first;
  else if (first === "play") {
    action = "play";
    arg = word.slice(4).trim();
  } else if (/^\d+$/.test(first)) {
    action = "play";
    arg = word;
  }
  let isAdmin = false;
  if (action === "stop") isAdmin = await requireAdmin(message, env).catch(() => false);
  const out = await unoAct(env, chatId, { ...(message.from || {}), isAdmin }, action, arg);
  if (out.text) {
    await tg.sendMessage(env, chatId, out.text, { parse_mode: "HTML", reply_markup: out.buttons ? { inline_keyboard: out.buttons } : undefined });
  } else if (out.alert) {
    await tg.sendMessage(env, chatId, out.alert, replyParams(message));
  }
  if (out.winner) await awardUnoWin(env, chatId, message.from || {});
}

async function awardUnoWin(env, chatId, user) {
  await ecoAdd(env, chatId, user, 25).catch(() => {});
}

async function extrasCommand(name, message, env, args) {
  const chatId = message.chat.id;
  const isGroup = message.chat.type === "group" || message.chat.type === "supergroup";
  const lang = await chatLang(env, chatId);

  if (name === "maintenance") {
    if (!isOwner(env, message)) return true;
    const value = String(args || "").trim().toLowerCase();
    if (value !== "on" && value !== "off") {
      await tg.sendMessage(env, chatId, `Maintenance: ${(await maintenanceOn(env)) ? "on" : "off"}\nSwitch it with maintenance on or maintenance off.`);
      return true;
    }
    await storePut(env, "maint", { on: value === "on" });
    maintMemo.at = Date.now();
    maintMemo.on = value === "on";
    await tg.sendMessage(env, chatId, `Maintenance: ${value}.`);
    return true;
  }

  if (name === "broadcast") {
    if (!isOwner(env, message)) return true;
    const text = String(args || "").trim();
    if (!text) {
      await tg.sendMessage(env, chatId, "Usage: broadcast <text>. It goes to every group the bot is in, never to private chats.");
      return true;
    }
    // A broadcast is rare: count the groups as they are right now.
    const keys = await kvListFresh(env, "chat:");
    const groups = keys.map((k) => k.slice("chat:".length)).filter((id) => id.startsWith("-")).slice(0, 200);
    let sent = 0;
    let failed = 0;
    for (const id of groups) {
      const ok = await tg.sendMessage(env, id, escapeHtml(text.slice(0, 3500)), { parse_mode: "HTML" }).then(() => true, () => false);
      if (ok) sent += 1;
      else failed += 1;
    }
    await tg.sendMessage(env, chatId, `Broadcast done: ${sent} groups reached, ${failed} failed.`);
    return true;
  }

  if (name === "fsub") {
    if (!isGroup) {
      await tg.sendMessage(env, chatId, "These commands only work inside groups.", replyParams(message));
      return true;
    }
    if (!(await requireAdmin(message, env))) {
      await tg.sendMessage(env, chatId, t(lang, "err.admins"), replyParams(message));
      return true;
    }
    const value = String(args || "").trim();
    if (/^off$/i.test(value)) {
      await saveSettings(env, chatId, { fsub: { channel: "" } });
      await tg.sendMessage(env, chatId, "Required channel: off.", replyParams(message));
      return true;
    }
    if (!/^@[A-Za-z0-9_]{4,}$/.test(value)) {
      const current = (await getSettings(env, chatId)).fsub.channel;
      await tg.sendMessage(env, chatId, `Required channel: ${current ? escapeHtml(current) : "off"}\nSet it with fsub @channelname, turn it off with fsub off. The bot must be an admin of that channel.`, replyParams(message));
      return true;
    }
    try {
      const me = await botInfo(env);
      await tg.getChatMember(env, value, me.id);
    } catch {
      await tg.sendMessage(env, chatId, "I cannot see that channel. Add me to it as an admin first, then try again.", replyParams(message));
      return true;
    }
    await saveSettings(env, chatId, { fsub: { channel: value } });
    await tg.sendMessage(env, chatId, `Members must join ${escapeHtml(value)} before they can write here.`, replyParams(message));
    return true;
  }

  if (name === "referral") {
    const me = await botInfo(env);
    const uid = (message.from || {}).id;
    const count = Number((await storeGet(env, `ref:${uid}`)) || 0);
    await tg.sendMessage(env, chatId, `Your invite link: https://t.me/${me.username}?start=ref_${uid}\nPeople who joined through it: ${count}`, replyParams(message));
    return true;
  }

  if (name === "uno") {
    await unoCommand(message, env, args);
    return true;
  }

  if (name === "mafia") {
    await mafiaCommand(message, env, args);
    return true;
  }

  if (name === "akinator") {
    await akinatorCommand(message, env, args);
    return true;
  }

  if (name === "export_users") {
    if (!isGroup) {
      await tg.sendMessage(env, chatId, "These commands only work inside groups.", replyParams(message));
      return true;
    }
    if (!(await requireAdmin(message, env))) {
      await tg.sendMessage(env, chatId, t(lang, "err.admins"), replyParams(message));
      return true;
    }
    const keys = (await kvList(env, `xp:${chatId}:`)).slice(0, 5000);
    const rows = ["user_id,xp,level"];
    for (const key of keys) {
      const xp = Number((await env.STATE.get(key)) || 0);
      rows.push(`${key.split(":")[2]},${xp},${levelFor(xp)}`);
    }
    const bytes = new TextEncoder().encode(rows.join("\n") + "\n");
    await tg.sendDocumentBytes(env, chatId, bytes, { filename: "members.csv", caption: `${keys.length} members` });
    return true;
  }
  return false;
}

async function onCommand(message, env, text) {
  const chatId = message.chat.id;
  const parsed = parseCommand(text);
  if (!parsed) return;

  const { name, args } = parsed;
  const isGroup = message.chat.type === "group" || message.chat.type === "supergroup";

  if (name !== "maintenance" && (await maintenanceOn(env)) && !isOwner(env, message)) {
    if (await markOnce(env, `mt:${chatId}`, 120)) {
      await tg.sendMessage(env, chatId, "The bot is under maintenance for a little while. Back soon.", replyParams(message)).catch(() => {});
    }
    return;
  }

  if (["broadcast", "maintenance", "fsub", "referral", "export_users", "uno", "mafia", "akinator"].includes(name)) {
    if (await extrasCommand(name, message, env, args)) return;
  }

  if (name === "start" && /^ref_\d+$/.test(args) && !isGroup && message.from) {
    const referrer = args.slice(4);
    if (referrer !== String(message.from.id) && (await markOnce(env, `refd:${message.from.id}`, 3600).catch(() => true))) {
      const seen = await storeGet(env, `refd:${message.from.id}`);
      if (!seen) {
        await storePut(env, `refd:${message.from.id}`, referrer);
        const n = Number((await storeGet(env, `ref:${referrer}`)) || 0);
        await storePut(env, `ref:${referrer}`, n + 1);
      }
    }
  }

  if (name === "start") {
    const lang = await chatLang(env, chatId);
    const keyboard = isGroup && !(await requireAdmin(message, env)) ? memberMenuKeyboard(lang) : mainKeyboard(lang);
    await tg.sendMessage(env, chatId, startText(lang), {
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: keyboard },
    });
    return;
  }

  if (name === "lang" || name === "language") {
    const lang = await chatLang(env, chatId);
    await tg.sendMessage(env, chatId, t(lang, "lang.choose"), {
      reply_markup: { inline_keyboard: langKeyboard(lang) },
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
      ask(env, { question: args, entries, preferred: settings.ai.provider, lang: langOf(settings) })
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
    const who = (message.reply_to_message && message.reply_to_message.from && !message.reply_to_message.from.is_bot ? message.reply_to_message.from : null) || message.from || {};
    await tg.sendMessage(env, chatId, await rankText(env, chatId, who), { parse_mode: "HTML", ...replyParams(message) });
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
    const sgId = firstMessageId(sent);
    if (sgId && env.STATE) {
      await env.STATE.put(`sg:${chatId}:${sgId}`, JSON.stringify({ y: [], n: [] }), { expirationTtl: 7 * 86400 });
    }
    return;
  }

  if (name === "remind") {
    await addReminder(message, env, args);
    return;
  }

  if (name === "summary") {
    const asked = Number((String(args || "").match(/\d+/) || [])[0] || 0);
    const admin = await requireAdmin(message, env);
    if (!asked && !admin) {
      await tg.sendMessage(
        env,
        chatId,
        "A full summary is for admins. Any member can ask for the last N messages: summary 20",
        replyParams(message)
      );
      return;
    }
    const count = asked ? Math.min(200, Math.max(3, asked)) : 100;
    const wait = cooling(`summary:${chatId}`, 60000);
    if (wait) {
      await tg.sendMessage(env, chatId, `A summary was just made. Wait ${wait}s.`, replyParams(message));
      return;
    }
    const entries = await readLog(env, chatId, count);
    if (entries.length < 3) {
      await tg.sendMessage(env, chatId, "Not enough messages to summarize yet.", replyParams(message));
      return;
    }
    const settings = await getSettings(env, chatId);
    const result = await safeAI(env, chatId, () =>
      summarize(env, { entries, preferred: settings.ai.provider, lang: langOf(settings) })
    );
    if (result) {
      await tg.sendMessage(env, chatId, `Summary of the last ${entries.length} messages:\n\n${result.text}`, replyParams(message)).catch(() => {});
    }
    return;
  }

  if (name === "transcribe") {
    await transcribeCommand(message, env, isGroup);
    return;
  }

  if (name === "note" || name === "notes") {
    await noteCommand(message, env, args, isGroup);
    return;
  }

  if (name === "afk") {
    await afkCommand(message, env, args);
    return;
  }

  if (name === "notify") {
    await notifyCommand(message, env, args, isGroup);
    return;
  }

  if (TEXT_TASKS[name]) {
    const lang = await chatLang(env, chatId);
    const replied = message.reply_to_message ? message.reply_to_message.text || message.reply_to_message.caption || "" : "";
    const source = String(args || "").trim() || String(replied || "").trim();
    if (source.length < 3) {
      await tg.sendMessage(env, chatId, tt(lang, "src"), replyParams(message));
      return;
    }
    const wait = cooling(`txt:${chatId}:${message.from && message.from.id}`, 5000);
    if (wait) {
      await tg.sendMessage(env, chatId, tt(lang, "wait", { s: wait }), replyParams(message));
      return;
    }
    const textSettings = await getSettings(env, chatId);
    if (!textSettings.ai.enabled) {
      await tg.sendMessage(env, chatId, t(lang, "err.ai"), replyParams(message));
      return;
    }
    const result = await safeAI(env, chatId, () =>
      ask(env, { question: `${TEXT_TASKS[name]}\n\n${source.slice(0, 4000)}`, lang })
    );
    if (result) await tg.sendMessage(env, chatId, result.text, replyParams(message)).catch(() => {});
    return;
  }

  if (TOOL_WORDS.has(name)) {
    const lang = await chatLang(env, chatId);
    const replied = message.reply_to_message ? message.reply_to_message.text || message.reply_to_message.caption || "" : "";
    const out = await runTool(name, args, {
      lang,
      env,
      chatId,
      userId: message.from && message.from.id,
      replyText: replied,
      by: displayName(message.from || {}),
    }).catch(() => null);
    if (!out) {
      await tg.sendMessage(env, chatId, tt(lang, "fail"), replyParams(message));
      return;
    }
    if (out.photo) {
      await tg.sendPhoto(env, chatId, out.photo, { caption: out.caption || "", replyTo: message.message_id }).catch(() => {});
      return;
    }
    await tg.sendMessage(env, chatId, out.text, out.html ? { parse_mode: "HTML", ...replyParams(message) } : replyParams(message));
    return;
  }

  if (GAMES2_WORDS.has(name)) {
    const lang = await chatLang(env, chatId);
    await games2Command(message, env, name, args, lang);
    return;
  }

  if (EXTRA_WORDS.has(name)) {
    const lang = await chatLang(env, chatId);
    await extraCommand(message, env, name, args, lang);
    return;
  }

  if (TOOL3_WORDS.has(name)) {
    const lang = await chatLang(env, chatId);
    // An image command reads the photo it is replying to, so fetch it once here
    // and hand the bytes to the tool.
    let photoBytes = null;
    let photoMime = "";
    const replied = message.reply_to_message || {};
    const photo = Array.isArray(replied.photo) && replied.photo.length ? replied.photo[replied.photo.length - 1] : null;
    const doc = replied.document || null;
    const fileId = photo ? photo.file_id : doc && String(doc.mime_type || "").startsWith("image/") ? doc.file_id : null;
    if (fileId) {
      photoBytes = await tg.downloadFile(env, fileId).catch(() => null);
      photoMime = photo ? MIME_JPEG : (doc && doc.mime_type) || MIME_JPEG;
    }
    const out = await runTool3(name, args, { lang, env, chatId, photoBytes, photoMime }).catch(() => null);
    if (!out) {
      await tg.sendMessage(env, chatId, tt(lang, "fail"), replyParams(message));
      return;
    }
    if (out.photoBytes) {
      await tg.sendPhotoBytes(env, chatId, out.photoBytes, { caption: out.caption || "", replyTo: message.message_id }).catch(() => {});
      return;
    }
    await tg.sendMessage(env, chatId, out.text, replyParams(message));
    return;
  }

  if (TOOL2_WORDS.has(name)) {
    const lang = await chatLang(env, chatId);
    const out = await runTool2(name, args, { lang, env, chatId }).catch(() => null);
    if (!out) {
      // A service that did not answer is not an unknown command: say the one
      // short line in the chat language and leave the bot running.
      await tg.sendMessage(env, chatId, tt(lang, "fail"), replyParams(message));
      return;
    }
    if (out.photo) {
      await tg.sendPhoto(env, chatId, out.photo, { caption: out.caption || "", replyTo: message.message_id }).catch(() => {});
      return;
    }
    await tg.sendMessage(env, chatId, out.text, out.html ? { parse_mode: "HTML", ...replyParams(message) } : replyParams(message));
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
    "feed",
    "filter",
    "role",
    "anticaps",
    "raid",
    "digest",
    "voice",
    "aimod",
    "antiforward",
    "servicemsgs",
    "rulesgate",
    "mutes",
    "bans",
    "purge",
    "dashboard",
    "tts",
    "say",
    "captcha",
    "promote",
    "demote",
    "reply",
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

  // The arcade runs for members in a group and in her DM. Only setup needs an
  // admin, and in a DM the person talking to her owns the place.
  if (GAME_WORD_COMMANDS.has(name)) {
    return gameAction(name, message, env, args);
  }

  if (name === "quiz" || name === "game" || name === "challenge") {
    const setup = /^(add|del|delete|daily|set|end|stop|reset|off)\b/i.test(String(args || ""));
    if (setup && isGroup && !(await requireAdmin(message, env))) {
      await tg.sendMessage(env, chatId, t(await chatLang(env, chatId), "err.setup"), replyParams(message));
      return;
    }
    const gameSettings = await getSettings(env, chatId);
    if (name === "quiz") return quizCommand(message, env, args, gameSettings);
    if (name === "game") return gameCommand(message, env, args, gameSettings);
    return challengeCommand(message, env, args, gameSettings);
  }

  if (name === "feedback") {
    const note = String(args || "").trim();
    if (!note) {
      await tg.sendMessage(env, chatId, "Write your feedback after the command: feedback <text>", replyParams(message));
      return;
    }
    const owner = String((env && env.OWNER_CHAT) || "");
    if (!owner) {
      await tg.sendMessage(env, chatId, "Feedback is not set up on this bot yet.", replyParams(message));
      return;
    }
    const last = feedbackSeen.get(String(chatId)) || 0;
    if (Date.now() - last < 10 * 60 * 1000) {
      await tg.sendMessage(env, chatId, "One feedback message every ten minutes, please.", replyParams(message));
      return;
    }
    const who = displayName(message.from || {});
    const where = (message.chat && message.chat.title) || "private chat";
    const sent = await tg
      .sendMessage(
        env,
        owner,
        feedbackNote({
          who: escapeHtml(who),
          id: (message.from || {}).id || "?",
          where: escapeHtml(where),
          chatId,
          note: escapeHtml(note.slice(0, 1500)),
        }),
      )
      .catch(() => null);
    if (!sent) {
      await tg.sendMessage(env, chatId, "Could not send that right now. Try again in a moment.", replyParams(message));
      return;
    }
    feedbackSeen.set(String(chatId), Date.now());
    await tg.sendMessage(env, chatId, "Thanks, that went to the admin.", replyParams(message));
    return;
  }

  if (!adminCommands.has(name)) {    await tg.sendMessage(env, chatId, deco(EMOJI.warn, t(await chatLang(env, chatId), "err.unknown")), replyParams(message));
    return;
  }
  if (!isGroup) {
    await tg.sendMessage(env, chatId, "These commands only work inside groups.", replyParams(message));
    return;
  }
  if (!(await requireAdmin(message, env))) {
    await tg.sendMessage(env, chatId, t(await chatLang(env, chatId), "err.admins"), replyParams(message));
    return;
  }

  const settings = await getSettings(env, chatId);

  switch (name) {
    case "feed": {
      await feedCommand(message, env, args, settings);
      return;
    }
    case "filter": {
      await filterCommand(message, env, args, settings);
      return;
    }
    case "role": {
      await roleCommand(message, env, args, settings);
      return;
    }
    case "anticaps": {
      await anticapsCommand(message, env, args, settings);
      return;
    }
    case "raid": {
      await raidCommand(message, env, args, settings);
      return;
    }
    case "digest": {
      await digestCommand(message, env, args, settings);
      return;
    }
    case "voice": {
      await voiceCommand(message, env, args, settings);
      return;
    }
    case "aimod": {
      await aimodCommand(message, env, args, settings);
      return;
    }
    case "antiforward": {
      await toggleCommand(message, env, args, settings, "antiforward", "Anti-forward");
      return;
    }
    case "servicemsgs": {
      await toggleCommand(message, env, args, settings, "serviceDelete", "Deleting join, leave and pin notices");
      return;
    }
    case "rulesgate": {
      await toggleCommand(message, env, args, settings, "rulesGate", "Rules before the captcha clears");
      return;
    }
    case "mutes": {
      await mutesCommand(message, env);
      return;
    }
    case "bans": {
      await bansCommand(message, env);
      return;
    }
    case "purge": {
      await purgeCommand(message, env, args);
      return;
    }
    case "dashboard": {
      await dashboardCommand(message, env, settings);
      return;
    }
    case "promote": {
      await promoteCommand(message, env, args);
      return;
    }
    case "demote": {
      await demoteCommand(message, env);
      return;
    }
    case "reply": {
      await replyCommand(message, env, args);
      return;
    }
    case "captcha": {
      await captchaCommand(message, env, args, settings);
      return;
    }
    case "tts": {
      await ttsCommand(message, env, args, settings);
      return;
    }
    case "say": {
      await sayCommand(message, env, args, settings);
      return;
    }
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
        await saveSettings(env, chatId, { raid: { locked: false } });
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
      const current = (settings.logs && settings.logs.channelId) || "";
      if (!args) {
        await tg.sendMessage(env, chatId, current ? `Logs go to ${escapeHtml(current)}.\nTry it with logs test, switch off with logs off.` : "Logs are off.\nSet a channel with logs @channel or a chat id, and the bot must be an admin there.", replyParams(message));
        return;
      }
      if (/^off$/i.test(args)) {
        await saveSettings(env, chatId, { logs: { channelId: "" } });
        await tg.sendMessage(env, chatId, "Logs off.", replyParams(message));
        return;
      }
      if (/^test$/i.test(args)) {
        if (!current) {
          await tg.sendMessage(env, chatId, "Logs are off. Set a channel first.", replyParams(message));
          return;
        }
        const ok = await tg.sendMessage(env, current, "Log test: this channel receives the group's logs.").then(() => true, () => false);
        await tg.sendMessage(env, chatId, ok ? "Test line sent." : "I could not post there. Check the channel and that I am an admin.", replyParams(message));
        return;
      }
      const target = args.replace(/^set\s+/i, "").trim();
      const reachable = await tg.sendMessage(env, target, "Logs for this group will appear here.").then(() => true, () => false);
      if (!reachable) {
        await tg.sendMessage(env, chatId, "I cannot post there, so nothing was saved. Add me as an admin of that channel first.", replyParams(message));
        return;
      }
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
    case "setrules": {
      const text = String(args || "").trim();
      const current = await getSettings(env, chatId);
      if (!text) {
        const existing = current.rules && current.rules.text;
        await tg.sendMessage(
          env,
          chatId,
          existing
            ? `<b>Group rules</b>\n${escapeHtml(existing)}\n\nChange them with: setrules followed by the new text.`
            : "Usage: setrules 1. Be kind. 2. No spam. (900 characters max)",
          { parse_mode: "HTML", ...replyParams(message) }
        );
        return;
      }
      await saveSettings(env, chatId, { rules: { text: text.slice(0, 900) } });
      await tg.sendMessage(
        env,
        chatId,
        current.rules && current.rules.gate
          ? "Rules saved. New members will see them in the welcome before the captcha clears."
          : "Rules saved. Members read them with rules; rulesgate on puts them in the welcome.",
        replyParams(message)
      );
      return;
    }
    case "settings": {
      if (/^export\b/i.test(args)) {
        await settingsExport(message, env, settings);
        return;
      }
      if (/^import\b/i.test(args)) {
        await settingsImport(message, env, args);
        return;
      }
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
      if (/^expiry\b/i.test(args)) {
        const days = Number((args.match(/(\d+)/) || [])[1] || 0);
        if (!Number.isInteger(days) || days < 0 || days > 365) {
          await tg.sendMessage(env, chatId, "Usage: warn expiry 7 (days, or 0 to keep warnings forever)", replyParams(message));
          return;
        }
        await saveSettings(env, chatId, { escalation: { expireDays: days } });
        await tg.sendMessage(
          env,
          chatId,
          days
            ? `Warnings now expire after ${days} days. Old ones stop counting on their own.`
            : "Warnings no longer expire. They pile up until someone clears them.",
          replyParams(message)
        );
        return;
      }
      const user = await findTarget(message, env, chatId);
      if (!user) {
        await tg.sendMessage(env, chatId, "Reply to the member's message or type /warn followed by their id.", replyParams(message));
        return;
      }
      const why = String(args || "")
        .replace(/^\d{5,}\s*/, "")
        .replace(/@[A-Za-z0-9_]+/g, "")
        .trim()
        .slice(0, 120);
      const strikes = await addStrike(env, chatId, user.id, why, Number(settings.escalation.expireDays) || 0);
      const decision = escalationFor(strikes, settings.escalation);
      await tg
        .sendMessage(env, chatId, `${mention(user)} warning ${strikes}. ${decision.text}`, { parse_mode: "HTML" })
        .catch(() => {});
      return;
    }
    case "warns": {
      const user = await findTarget(message, env, chatId);
      if (!user) {
        await tg.sendMessage(env, chatId, "Reply to the member, or give their id or @username.", replyParams(message));
        return;
      }
      const expireDays = Number(settings.escalation.expireDays) || 0;
      const list = await getStrikeList(env, chatId, user.id, expireDays);
      if (!list.length) {
        await tg.sendMessage(env, chatId, `${displayName(user)}: clean sheet. Not a single warning.`, replyParams(message));
        return;
      }
      const lines = list.map((item, i) => {
        const when = item.at ? new Date(item.at).toISOString().slice(0, 16).replace("T", " ") : "unknown";
        return `${i + 1}. ${when} UTC - ${item.reason || "no reason recorded"}`;
      });
      const tail = expireDays ? `\n\nWarnings expire after ${expireDays} days.` : "";
      await tg.sendMessage(
        env,
        chatId,
        `<b>${escapeHtml(displayName(user))}</b>: ${list.length} warning(s)\n${escapeHtml(lines.join("\n"))}${tail}`,
        { parse_mode: "HTML", ...replyParams(message) }
      );
      return;
    }
    case "resetwarns": {
      const user = await findTarget(message, env, chatId);
      if (!user) {
        await tg.sendMessage(env, chatId, "Reply to the member, or give their id or @username.", replyParams(message));
        return;
      }
      await clearStrikes(env, chatId, user.id);
      await tg.sendMessage(env, chatId, `Strikes cleared for ${displayName(user)}.`, replyParams(message));
      return;
    }
    case "mute": {
      await muteCommand(message, env, args, settings);
      return;
    }
    case "unmute": {
      const user = await findTarget(message, env, chatId);
      if (!user) {
        await tg.sendMessage(env, chatId, "Reply to the member, or give their id or @username.", replyParams(message));
        return;
      }
      await storeDel(env, `mute:${chatId}:${user.id}`).catch(() => {});
      try {
        await tg.unrestrictChatMember(env, chatId, user.id);
        await tg.sendMessage(env, chatId, `${displayName(user)} unmuted.`, replyParams(message));
      } catch {
        await warnRights(env, chatId);
      }
      return;
    }
    case "ban": {
      const user = await findTarget(message, env, chatId);
      if (!user) {
        await tg.sendMessage(env, chatId, "Reply to the member, or give their id or @username.", replyParams(message));
        return;
      }
      try {
        await tg.banChatMember(env, chatId, user.id);
        await storePut(env, `ban:${chatId}:${user.id}`, {
          at: Date.now(),
          reason: String(args || "").replace(/^\d{5,}\s*/, "").slice(0, 120),
          name: displayName(user),
        });
        if (message.reply_to_message) await tg.deleteMessage(env, chatId, message.reply_to_message.message_id).catch(() => {});
        await tg.sendMessage(env, chatId, `${displayName(user)} banned.`, replyParams(message));
      } catch {
        await warnRights(env, chatId);
      }
      return;
    }
    case "unban": {
      const user = await findTarget(message, env, chatId);
      if (!user) {
        await tg.sendMessage(env, chatId, "Reply to the member, or give their id or @username.", replyParams(message));
        return;
      }
      await storeDel(env, `ban:${chatId}:${user.id}`).catch(() => {});
      try {
        await tg.unbanChatMember(env, chatId, user.id);
        await tg.sendMessage(env, chatId, `${displayName(user)} unbanned.`, replyParams(message));
      } catch {
        await warnRights(env, chatId);
      }
      return;
    }
    case "kick": {
      const user = await findTarget(message, env, chatId);
      if (!user) {
        await tg.sendMessage(env, chatId, "Reply to the member, or give their id or @username.", replyParams(message));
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
    `AI moderation: ${settings.antispam.ai === false ? "off" : "on"}`,
    `Anti-caps: ${settings.anticaps.enabled ? "on" : "off"}`,
    `Anti-raid: ${settings.raid.enabled === false ? "off" : "on"} (${settings.raid.threshold || 20} joins per minute)${settings.raid.locked ? " - LOCKED" : ""}`,
    `Channel feed here: ${settings.feed.enabled ? "on" : "off"} (${(settings.feed.channels || []).length} channels)`,
    `Daily digest: ${settings.digest.enabled ? `on at ${settings.digest.time} UTC` : "off"}`,
    `Voice transcription: ${settings.voice.enabled ? "on" : "off"}`,
    `Auto-replies: ${(settings.filters.items || []).length} - Notes: ${(settings.notes.items || []).length} - Roles: ${(settings.roles.items || []).length}`,
    `Anti-forward: ${settings.antiforward.enabled === false ? "off" : "on"} - Service messages: ${settings.serviceDelete.enabled ? "deleted" : "kept"} - Rules gate: ${settings.rules.gate ? "on" : "off"}`,
    `Voice: text to speech ${settings.tts.enabled ? "on" : "off"}${settings.tts.auto ? " (announcements too)" : ""}, warning expiry ${settings.escalation.expireDays ? `${settings.escalation.expireDays} days` : "never"}`,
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
  const reportKey = `reports:${chatId}`;
  const seenReports = Number((await storeGet(env, reportKey)) || 0) + 1;
  await storePut(env, reportKey, seenReports, 86400);
  await tg.sendMessage(
    env,
    chatId,
    sent
      ? "Report sent to the admins. I have logged it."
      : "I could not reach the admins privately. They need to start a chat with me first.",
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
        const settings2 = await getSettings(env, chatId).catch(() => null);
        if (settings2 && settings2.tts && settings2.tts.enabled && settings2.tts.auto) {
          await sendTts(env, chatId, item.text, { lang: langOf(settings2) }).catch(() => {});
        }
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


// --- games -------------------------------------------------------------------
// A small arcade. Every game runs in a group and in her DM, scores stay per
// chat, and every answer is one or two lines with a button to go again.

function gamesKeyboard(lang) {
  return [
    [
      { text: `🎲 ${t(lang, "g.dice")}`, callback_data: "gm:dice" },
      { text: `🎯 ${t(lang, "g.guess")}`, callback_data: "gm:guess" },
    ],
    [
      { text: `🔮 ${t(lang, "g.ball")}`, callback_data: "gm:ball" },
      { text: `😂 ${t(lang, "g.joke")}`, callback_data: "gm:joke" },
    ],
    [
      { text: `🤔 ${t(lang, "g.wyr")}`, callback_data: "gm:wyr" },
      { text: `🏆 ${t(lang, "g.board")}`, callback_data: "gm:board" },
    ],
    [
      { text: `🧠 ${t(lang, "g.quiz")}`, callback_data: "gm:quiz" },
      { text: `🪙 ${t(lang, "g.coin")}`, callback_data: "gm:coin" },
    ],
    [
      { text: `🔤 ${t(lang, "g.word")}`, callback_data: "gm:word" },
      { text: `↩️ ${t(lang, "btn.back")}`, callback_data: "menu:home" },
    ],
  ];
}

const GAME_WORD_COMMANDS = new Set(["dice", "coin", "flip", "ball", "wyr", "guess", "scramble"]);

const EIGHT_BALL = [
  "Yes. And you already knew that.",
  "No. Next question.",
  "Ask me again after coffee.",
  "Absolutely, but bring snacks.",
  "The odds say no. The vibes say maybe.",
  "Yes, and it will be funnier than you expect.",
  "Not today. Try tomorrow, the moon is better.",
  "Signs point to yes, with a small side of chaos.",
  "Nope, and you are lucky I am the one telling you.",
  "Very likely. Do not overthink it.",
  "Ask a simpler question and I will lie to you less.",
  "Yes. Also, hydrate.",
  "My gut says yes. My gut is usually hungry though.",
  "Hmm. Sixty percent yes, forty percent drama.",
  "Definitely not. You will thank me later.",
  "Give it a week, then ask me again.",
  "Yes, but only if you do the brave version.",
  "The answer is yes and it comes with a plot twist.",
  "Hard no. Soft maybe. Depends who is asking.",
  "Go for it. Worst case, we get a good story.",
];

const WOULD_YOU_RATHER = [
  ["🐢 a turtle that follows you everywhere", "🦜 a parrot that repeats your last sentence"],
  ["☕ free coffee forever", "🍕 free pizza forever"],
  ["🏃 run at the speed of sound", "🧠 read minds one hour a day"],
  ["📱 a phone that never dies", "💻 a laptop that never lags"],
  ["🎵 only hear songs you love", "🎬 only watch films you have never seen"],
  ["🌧️ it rains every weekend", "☀️ it is hot every weekday"],
  ["🚀 go to space once", "🐋 dive to the bottom of the sea once"],
  ["🍫 never eat chocolate again", "🥤 never drink soda again"],
  ["🗣️ always say what you think", "🤐 never speak for one day a week"],
  ["⏰ wake up at 5am every day", "😴 sleep at 3am every night"],
  ["🎮 the best gaming setup", "🏝️ a free trip every year"],
  ["🕵️ know every secret in the group", "🙈 forget every embarrassing thing you did"],
  ["🍳 only eat food you cooked", "🥡 only eat takeaway for a year"],
  ["🎤 be famous for one week", "🤫 be invisible for one week"],
  ["🐕 a dog that talks", "🐈 a cat that does your homework"],
  ["🏆 win every argument", "😌 never need to argue"],
  ["📚 remember everything you read", "🎧 remember every song you hear"],
  ["🚗 a car that parks itself", "🧹 a robot that cleans your room"],
  ["🌍 travel anywhere for free", "💰 get paid to stay home"],
  ["🎲 luck in every game", "😅 no bad luck for a year"],
];

const DICE_QUIPS = [
  "The dice have spoken.",
  "Not bad. I have seen worse.",
  "Rude dice.",
  "Somebody bribed those dice.",
  "That is a number, all right.",
  "Fortune is warming up.",
];

const COIN_SIDES = [
  "The universe says yes.",
  "Not today.",
  "Fate flipped it. Blame fate.",
  "Coins do not lie. Much.",
];

const GUESS_MAX_TRIES = 7;

function playAgain(callback, rows = [], lang = "en") {
  return {
    inline_keyboard: [
      ...rows,
      [
        { text: `▶️ ${t(lang, "btn.again")}`, callback_data: callback },
        { text: `🎮 ${t(lang, "btn.games")}`, callback_data: "gm:menu" },
      ],
    ],
  };
}

async function sendGameMenu(env, chatId, lang = "en") {
  await tg.sendMessage(env, chatId, `🎮 ${t(lang, "menu.games_title")}`, {
    reply_markup: { inline_keyboard: gamesKeyboard(lang) },
  });
}

// Content the model writes for a non-English chat, so the joke or the choice
// arrives in the reader's language instead of the English bank.
async function aiText(env, call) {
  try {
    const out = await call();
    return out && out.text ? String(out.text).trim() : "";
  } catch {
    return "";
  }
}

function rollDiceText(arg, lang = "en") {
  const count = Math.min(6, Math.max(1, Number(arg) || 2));
  const rolls = Array.from({ length: count }, () => 1 + Math.floor(Math.random() * 6));
  const total = rolls.reduce((sum, n) => sum + n, 0);
  const doubles = rolls.length > 1 && rolls.every((n) => n === rolls[0]);
  const line = t(lang, "dice.line", { rolls: rolls.join(" + "), total });
  // The quips are English one-liners; other languages just get the numbers.
  if (doubles) return `${line}\n${t(lang, "dice.doubles")}`;
  return lang === "en" ? `${line}\n${pickFrom(DICE_QUIPS)}` : line;
}

function coinText(lang = "en") {
  const heads = Math.random() < 0.5;
  const side = heads ? t(lang, "coin.heads") : t(lang, "coin.tails");
  return lang === "en" ? `${side} ${pickFrom(COIN_SIDES)}` : side;
}

async function eightBallText(env, chatId, question, lang = "en") {
  const asked = String(question || "").trim().slice(0, 120);
  let answer = "";
  if (lang !== "en") {
    answer = await aiText(env, () => makeCreative(env, { kind: "ball", lang }));
  }
  if (!answer) answer = pickFrom(EIGHT_BALL);
  return asked ? `🔮 <i>${escapeHtml(asked)}</i>\n${escapeHtml(answer)}` : `🔮 ${escapeHtml(answer)}`;
}

async function jokeText(env, chatId, settings, lang = "en") {
  try {
    const out = await makeJoke(env, { preferred: settings && settings.ai ? settings.ai.provider : null, lang });
    const line = String((out && out.text) || "").replace(/\s+/g, " ").trim().slice(0, 300);
    if (line) return `😂 ${escapeHtml(line)}`;
  } catch {
    /* the bank always has one */
  }
  return `😂 ${pickFrom(JOKES)}`;
}

const GAMES2_WORDS = new Set(["flag", "logo", "mathduel", "hangman", "wordchain"]);

function g2Keyboard(labels) {
  const rows = [];
  for (let i = 0; i < labels.length; i += 2) {
    rows.push(labels.slice(i, i + 2).map((label, j) => ({ text: String(label).slice(0, 28), callback_data: `g2:a:${i + j}` })));
  }
  return { inline_keyboard: rows };
}

function replyTo(message) {
  return { message_id: message.message_id, allow_sending_without_reply: true };
}

async function games2Command(message, env, name, args, lang) {
  const chatId = message.chat.id;
  const raw = String(args || "").trim();

  if (name === "flag" || name === "logo") {
    const bank = name === "flag" ? FLAGS : LOGOS;
    const row = pick(bank, 1)[0];
    const answer = name === "flag" ? (lang === "ar" ? row[2] : row[1]) : row[1];
    const decoys = name === "flag"
      ? pick(bank.filter((other) => other !== row), 3).map((other) => (lang === "ar" ? other[2] : other[1]))
      : row[2];
    const options = pick([answer, ...decoys], 4);
    const head = g(lang, name === "flag" ? "flag_head" : "logo_head");
    const sent = await tg.sendMessage(env, chatId, `${head}\n${row[0]}`, { reply_markup: g2Keyboard(options), reply_parameters: replyTo(message) });
    const messageId = firstMessageId(sent);
    if (messageId) await storePut(env, `g2:${chatId}:${messageId}`, { answer, options, kind: name }, 1800);
    return;
  }

  if (name === "mathduel") {
    const problem = mathProblem();
    await storePut(env, `g2live:${chatId}`, { kind: "math", answer: String(problem.a) }, 900);
    await tg.sendMessage(env, chatId, `${g(lang, "math_head")}\n<b>${problem.q} = ?</b>\n\n${g(lang, "math_ask")}`, {
      parse_mode: "HTML",
      reply_parameters: replyTo(message),
    });
    return;
  }

  if (name === "hangman" || name === "wordchain") {
    await games2Turn(message, env, name, raw, lang);
    return;
  }
}

// One turn of hangman or wordchain. The command and a plain chat message both
// land here, so a player can type "hangman" once and then just send letters.
async function games2Turn(message, env, name, raw, lang) {
  const chatId = message.chat.id;
  const key = `g2live:${chatId}`;
  const state = await storeGet(env, key);
  const active = state && state.kind === name ? state : null;
  const bank = words(lang);

  if (name === "hangman") {
    if (!active) {
      const word = pick(bank, 1)[0];
      await storePut(env, key, { kind: "hangman", word, guessed: [], tries: 6 }, 1800);
      await tg.sendMessage(env, chatId, `${g(lang, "hang_head")}\n<code>${maskWord(word, new Set())}</code>\n\n${g(lang, "hang_guess")}`, { parse_mode: "HTML", reply_parameters: replyTo(message) });
      return true;
    }
    const letter = String(raw || "").trim().slice(0, 1).toLowerCase();
    if (!letter || !/^[a-z\u0600-\u06FF\u0400-\u04FF\u0900-\u097F\u4e00-\u9fff]$/i.test(letter)) {
      await tg.sendMessage(env, chatId, g(lang, "hang_guess"), { reply_parameters: replyTo(message) });
      return true;
    }
    const guessed = new Set(active.guessed || []);
    guessed.add(letter);
    const solved = [...active.word].every((ch) => ch === " " || guessed.has(ch.toLowerCase()));
    if (solved) {
      await storeDel(env, key);
      await tg.sendMessage(env, chatId, `${g(lang, "hang_win")}: <b>${escapeHtml(active.word)}</b>`, { parse_mode: "HTML", reply_parameters: replyTo(message) });
      return true;
    }
    const wrong = [...guessed].filter((ch) => !active.word.toLowerCase().includes(ch)).length;
    const tries = 6 - wrong;
    if (tries <= 0) {
      await storeDel(env, key);
      await tg.sendMessage(env, chatId, `${g(lang, "hang_lose")}: <b>${escapeHtml(active.word)}</b>`, { parse_mode: "HTML", reply_parameters: replyTo(message) });
      return true;
    }
    await storePut(env, key, { kind: "hangman", word: active.word, guessed: [...guessed], tries }, 1800);
    await tg.sendMessage(env, chatId, `<code>${maskWord(active.word, guessed)}</code>\n${"❤️".repeat(tries)}`, { parse_mode: "HTML", reply_parameters: replyTo(message) });
    return true;
  }

  // wordchain
  if (!active) {
    const start = pick(bank, 1)[0];
    await storePut(env, key, { kind: "wordchain", last: start, used: [start] }, 3600);
    await tg.sendMessage(env, chatId, `${g(lang, "chain_head")}\n${g(lang, "chain_start")} <b>${escapeHtml(start)}</b>`, { parse_mode: "HTML", reply_parameters: replyTo(message) });
    return true;
  }
  const word = String(raw || "").trim().split(/\s+/)[0].toLowerCase();
  const need = String(active.last).slice(-1).toLowerCase();
  const used = active.used || [];
  if (!word || word[0] !== need || used.includes(word)) {
    await tg.sendMessage(env, chatId, `${g(lang, "chain_no")}\n${g(lang, "chain_next")} <b>${escapeHtml(need)}</b>`, { parse_mode: "HTML", reply_parameters: replyTo(message) });
    return true;
  }
  const reply = pick(bank.filter((w) => w[0].toLowerCase() === word.slice(-1) && !used.includes(w)), 1)[0];
  if (!reply) {
    await storeDel(env, key);
    await tg.sendMessage(env, chatId, `${g(lang, "chain_ok")}: ${escapeHtml(word)} 🎉`, { parse_mode: "HTML", reply_parameters: replyTo(message) });
    return true;
  }
  await storePut(env, key, { kind: "wordchain", last: reply, used: [...used, word, reply] }, 3600);
  await tg.sendMessage(env, chatId, `${g(lang, "chain_ok")}: <b>${escapeHtml(reply)}</b>`, { parse_mode: "HTML", reply_parameters: replyTo(message) });
  return true;
}

// A plain message during a game is a move, not a question for the AI. Kept to
// one extra read: the game state lives in a single key per chat.
async function games2Live(message, env, text) {
  const chatId = message.chat.id;
  const body = String(text || "").trim();
  if (!body || body.length > 24 || body.startsWith("/")) return false;
  const state = await storeGet(env, `g2live:${chatId}`).catch(() => null);
  if (!state) return false;
  const lang = await chatLang(env, chatId);

  if (state.kind === "math") {
    if (!/^[-+]?[\d\s.,]+$/.test(body)) return false;
    const guess = Number(body.replace(/[^\d.-]/g, ""));
    if (Number.isFinite(guess) && String(guess) === String(state.answer)) {
      await storeDel(env, `g2live:${chatId}`);
      const who = displayName(message.from || {});
      await tg.sendMessage(env, chatId, `🎉 ${escapeHtml(who)}: ${g(lang, "answer_ok")} \u2014 <b>${escapeHtml(String(state.answer))}</b>`, {
        parse_mode: "HTML",
        reply_parameters: replyTo(message),
      }).catch(() => {});
    }
    return true;
  }
  if (state.kind === "hangman" && body.length === 1) {
    await games2Turn(message, env, "hangman", body, lang);
    return true;
  }
  if (state.kind === "wordchain" && /^\S+$/.test(body)) {
    const need = String(state.last || "").slice(-1).toLowerCase();
    if (body.toLowerCase()[0] !== need) return false;
    await games2Turn(message, env, "wordchain", body, lang);
    return true;
  }
  return false;
}

const EXTRA_WORDS = new Set(["pdf_chat", "exif", "burn", "fake_id", "tempmail"]);

const XEN = {
  burn_head: "This message deletes itself in 10 seconds.",
  burn_none: "Send the text with the command, or reply to a message.",
  exif_none: "Reply to a photo and I'll read what's hidden in it.",
  exif_head: "What this photo reveals",
  exif_empty: "No camera, no location, no date. Clean photo.",
  pdf_none: "Reply to a PDF file and I'll read it for you.",
  pdf_loaded: "Read it: {n} characters. Ask me anything about it.",
  pdf_fail: "I couldn't pull text out of that PDF. It may be scanned pages.",
  temp_head: "Your temp inbox",
  temp_check: "Check with: /tempmail check",
  temp_none: "Inbox is empty. Codes show up here when they arrive.",
  fake_head: "Fake test data, for testing sites only",
};

function x(lang, key, vars) {
  let out = XEN[key] || "";
  if (vars) for (const [k, v] of Object.entries(vars)) out = out.split(`{${k}}`).join(String(v));
  return out;
}

function qs(params) {
  return Object.entries(params)
    .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
    .join("&");
}

async function extraCommand(message, env, name, args, lang) {
  const chatId = message.chat.id;
  const raw = String(args || "").trim();
  const replied = message.reply_to_message || {};

  if (name === "burn") {
    const body = raw || replied.text || replied.caption || "";
    if (!body) {
      await tg.sendMessage(env, chatId, x(lang, "burn_none"), replyParams(message));
      return;
    }
    const sent = await tg.sendMessage(env, chatId, `🔥 ${x(lang, "burn_head")}\n\n${body}`.slice(0, 3900));
    const mid = firstMessageId(sent);
    if (mid && ctxRef && typeof ctxRef.waitUntil === "function") {
      ctxRef.waitUntil((async () => {
        await new Promise((done) => setTimeout(done, 10000));
        await tg.deleteMessage(env, chatId, mid).catch(() => {});
      })());
    }
    return;
  }

  if (name === "exif") {
    const photo = Array.isArray(replied.photo) && replied.photo.length ? replied.photo[replied.photo.length - 1] : null;
    const doc = replied.document || null;
    const fileId = photo ? photo.file_id : doc && String(doc.mime_type || "").startsWith("image/") ? doc.file_id : null;
    if (!fileId) {
      await tg.sendMessage(env, chatId, x(lang, "exif_none"), replyParams(message));
      return;
    }
    const bytes = await tg.downloadFile(env, fileId).catch(() => null);
    if (!bytes) {
      await tg.sendMessage(env, chatId, tt(lang, "fail"), replyParams(message));
      return;
    }
    const meta = readExif(bytes);
    const lines = [];
    if (meta) {
      if (meta.make || meta.model) lines.push(`📱 ${escapeHtml([meta.make, meta.model].filter(Boolean).join(" "))}`);
      if (meta.taken || meta.date) lines.push(`🗓 ${escapeHtml(meta.taken || meta.date)}`);
      if (meta.w && meta.h) lines.push(`🖼 ${meta.w}x${meta.h}`);
      if (meta.software) lines.push(`⚙️ ${escapeHtml(meta.software)}`);
      const gps = meta.gps || {};
      if (gps.lat && gps.lon) {
        const lat = dmsToDeg(gps.lat, gps.latRef);
        const lon = dmsToDeg(gps.lon, gps.lonRef);
        lines.push(`📍 ${lat.toFixed(5)}, ${lon.toFixed(5)}\nhttps://maps.google.com/?q=${lat.toFixed(5)},${lon.toFixed(5)}`);
      }
    }
    if (!lines.length) {
      await tg.sendMessage(env, chatId, x(lang, "exif_empty"), replyParams(message));
      return;
    }
    await tg.sendMessage(env, chatId, `<b>${x(lang, "exif_head")}</b>\n${lines.join("\n")}`, { parse_mode: "HTML", reply_parameters: replyTo(message) });
    return;
  }

  if (name === "pdf_chat") {
    const doc = replied.document || null;
    const isPdf = doc && (/pdf/i.test(String(doc.mime_type || "")) || /\.pdf$/i.test(String(doc.file_name || "")));
    if (isPdf) {
      if (Number(doc.file_size || 0) > 15 * 1024 * 1024) {
        await tg.sendMessage(env, chatId, x(lang, "pdf_fail"), replyParams(message));
        return;
      }
      const bytes = await tg.downloadFile(env, doc.file_id).catch(() => null);
      if (!bytes) {
        await tg.sendMessage(env, chatId, tt(lang, "fail"), replyParams(message));
        return;
      }
      const text = await pdfToText(bytes).catch(() => "");
      if (!text || text.length < 40) {
        await tg.sendMessage(env, chatId, x(lang, "pdf_fail"), replyParams(message));
        return;
      }
      await storePut(env, `pdf:${chatId}`, { name: String(doc.file_name || "PDF").slice(0, 60), text }, 7200);
      await tg.sendMessage(env, chatId, `📄 ${x(lang, "pdf_loaded", { n: text.length })}`, replyParams(message));
      return;
    }
    const saved = await storeGet(env, `pdf:${chatId}`).catch(() => null);
    if (!saved || !saved.text) {
      await tg.sendMessage(env, chatId, x(lang, "pdf_none"), replyParams(message));
      return;
    }
    const question = raw || replied.text || "";
    if (!question) {
      await tg.sendMessage(env, chatId, x(lang, "pdf_none"), replyParams(message));
      return;
    }
    const answer = await runChat(env, {
      messages: [
        {
          role: "system",
          content: `${PDF_ANSWER_PROMPT}${saved.name}\n\n${saved.text}`,
        },
        { role: "user", content: question.slice(0, 500) },
      ],
      maxTokens: 500,
    }).catch(() => null);
    const out = String((answer && answer.text) || "").trim();
    await tg.sendMessage(env, chatId, out ? out.slice(0, 3500) : tt(lang, "fail"), replyParams(message));
    return;
  }

  if (name === "fake_id") {
    const first = pick(FAKE.first, 1)[0];
    const last = pick(FAKE.last, 1)[0];
    const street = pick(FAKE.street, 1)[0];
    const city = pick(FAKE.city, 1)[0];
    const year = 1970 + Math.floor(Math.random() * 35);
    const month = 1 + Math.floor(Math.random() * 12);
    const day = 1 + Math.floor(Math.random() * 28);
    const phone = `+1 555 ${String(100 + Math.floor(Math.random() * 899))} ${String(1000 + Math.floor(Math.random() * 8999))}`;
    const lines = [
      `👤 ${first} ${last}`,
      `🏠 ${10 + Math.floor(Math.random() * 980)} ${street}, ${city}`,
      `📞 ${phone}`,
      `📧 ${first.toLowerCase()}.${last.toLowerCase()}${Math.floor(Math.random() * 90) + 10}@example.com`,
      `🎂 ${String(day).padStart(2, "0")}/${String(month).padStart(2, "0")}/${year}`,
      `💳 4242 4242 4242 4242 · 12/30 · 123`,
    ];
    await tg.sendMessage(env, chatId, `<b>${x(lang, "fake_head")}</b>\n${lines.join("\n")}`, { parse_mode: "HTML", reply_parameters: replyTo(message) });
    return;
  }

  if (name === "tempmail") {
    const mode = raw.toLowerCase().split(/\s+/)[0];
    const UA = BOT_UA;
    const call = async (params) => {
      const url = `https://api.guerrillamail.com/ajax.php?${params}`;
      const res = await fetch(url, { headers: { accept: "application/json", "user-agent": UA } });
      if (!res.ok) return null;
      return res.json().catch(() => null);
    };
    let box = await storeGet(env, `tmpmail:${chatId}`).catch(() => null);

    if (!box || mode === "new") {
      const made = await call(qs({ f: "get_email_address", lang: "en" })).catch(() => null);
      if (!made || !made.email_addr) {
        await tg.sendMessage(env, chatId, tt(lang, "fail"), replyParams(message));
        return;
      }
      const nice = `astraea${Math.floor(Math.random() * 90000) + 10000}`;
      const named = await call(qs({ f: "set_email_user", email_user: nice, sid_token: made.sid_token, lang: "en" })).catch(() => null);
      box = { address: (named && named.email_addr) || made.email_addr, sid: (named && named.sid_token) || made.sid_token, seen: [] };
      await storePut(env, `tmpmail:${chatId}`, box, 3300);
      await tg.sendMessage(env, chatId, `📨 <b>${x(lang, "temp_head")}</b>\n<code>${escapeHtml(box.address)}</code>\n\n${x(lang, "temp_check")}`, { parse_mode: "HTML", reply_parameters: replyTo(message) });
      return;
    }

    const list = await call(qs({ f: "check_email", seq: 0, sid_token: box.sid, lang: "en" })).catch(() => null);
    const rows = (list && Array.isArray(list.list)) ? list.list : [];
    if (!rows.length) {
      await tg.sendMessage(env, chatId, `📨 <code>${escapeHtml(box.address)}</code>\n${x(lang, "temp_none")}`, { parse_mode: "HTML", reply_parameters: replyTo(message) });
      return;
    }
    const top = rows.slice(0, 5).map((m) => `• <b>${escapeHtml(String(m.mail_subject || "(no subject)").slice(0, 60))}</b>\n  ${escapeHtml(String(m.mail_from || "?").slice(0, 40))}`);
    const newest = rows[rows.length - 1];
    const full = await call(qs({ f: "fetch_email", email_id: newest.mail_id, sid_token: box.sid, lang: "en" })).catch(() => null);
    const body = full && full.mail_body ? String(full.mail_body).replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim().slice(0, 700) : "";
    await tg.sendMessage(env, chatId, `📨 <code>${escapeHtml(box.address)}</code>\n${top.join("\n")}${body ? `\n\n${escapeHtml(body)}` : ""}`, { parse_mode: "HTML", reply_parameters: replyTo(message) });
    return;
  }

}

const FAKE = {
  first: "Omar|Layla|Adam|Nour|Youssef|Maya|Karim|Sara|Ali|Hana|Daniel|Emma|Lucas|Sofia|Noah|Mila".split("|"),
  last: "Hassan|Ibrahim|Fahmy|Nasser|Saleh|Kamal|Rashid|Fouad|Miller|Brooks|Silva|Novak|Kim|Reyes".split("|"),
  street: "Maple St|El Nil St|Oak Ave|Corniche Rd|Pine Ln|Garden St|King Rd|Harbor Dr".split("|"),
  city: "Cairo|Alexandria|Dubai|Austin|Lisbon|Berlin|Toronto|Istanbul|Manchester|Nairobi".split("|"),
};

async function wyrPair(env, chatId, lang = "en") {
  // Local first: every language has its own pairs in i18n-games.js, so a game
  // costs no AI quota and keeps working after the free tier is spent.
  return pickFrom(wyrPairs(lang));
}

function wyrText(pair, lang = "en") {
  return [t(lang, "wyr.title"), `🅰️ ${escapeHtml(pair[0])}`, `🅱️ ${escapeHtml(pair[1])}`].join("\n");
}

function wyrKeyboard(lang = "en") {
  return {
    inline_keyboard: [
      [
        { text: "🅰️ A", callback_data: "gm:wyr:a" },
        { text: "🅱️ B", callback_data: "gm:wyr:b" },
      ],
      [
        { text: `🔄 ${t(lang, "btn.newone")}`, callback_data: "gm:wyr" },
        { text: `🎮 ${t(lang, "btn.games")}`, callback_data: "gm:menu" },
      ],
    ],
  };
}

function guessKey(chatId, userId) {
  return `gn:${chatId}:${userId}`;
}

async function startGuess(env, chatId, user, lang = "en") {
  const secret = 1 + Math.floor(Math.random() * 100);
  await storePut(env, guessKey(chatId, user.id), { secret, tries: 0, name: displayName(user) }, 900);
  await tg.sendMessage(env, chatId, t(lang, "guess.start", { tries: GUESS_MAX_TRIES }), {
    reply_markup: playAgain("gm:guess", [], lang),
  });
}

// A bare number while a round is open is a guess, in a group or in her DM.
async function checkGuessNumber(env, chatId, message) {
  const user = (message && message.from) || {};
  if (!user.id) return false;
  const raw = String(message.text || "").trim();
  if (!/^\d{1,3}$/.test(raw)) return false;
  const key = guessKey(chatId, user.id);
  const game = await storeGet(env, key);
  if (!game || !game.secret) return false;
  const guess = Number(raw);
  if (guess < 1 || guess > 100) return false;
  const tries = Number(game.tries || 0) + 1;
  const lang = await chatLang(env, chatId);
  if (guess === game.secret) {
    await storeDel(env, key);
    await addPoint(env, chatId, user.id, displayName(user));
    const praise = t(lang, tries === 1 ? "guess.praise1" : tries <= 3 ? "guess.praise2" : "guess.praise3");
    await tg.sendMessage(env, chatId, t(lang, "guess.win", { secret: game.secret, tries, praise }), {
      parse_mode: "HTML",
      reply_markup: playAgain("gm:guess", [[{ text: `🏆 ${t(lang, "g.board")}`, callback_data: "gm:board" }]], lang),
    });
    return true;
  }
  if (tries >= GUESS_MAX_TRIES) {
    await storeDel(env, key);
    await tg.sendMessage(env, chatId, t(lang, "guess.lose", { secret: game.secret, tries: GUESS_MAX_TRIES }), {
      parse_mode: "HTML",
      reply_markup: playAgain("gm:guess", [], lang),
    });
    return true;
  }
  await storePut(env, key, { ...game, tries }, 900);
  const left = GUESS_MAX_TRIES - tries;
  await tg.sendMessage(env, chatId, t(lang, guess < game.secret ? "guess.higher" : "guess.lower", { left }));
  return true;
}

async function gameAction(name, message, env, args) {
  const chatId = message.chat.id;
  const lang = await chatLang(env, chatId);
  if (name === "dice") {
    await tg.sendMessage(env, chatId, rollDiceText(args, lang), { parse_mode: "HTML", reply_markup: playAgain("gm:dice", [], lang) });
    return;
  }
  if (name === "coin" || name === "flip") {
    await tg.sendMessage(env, chatId, coinText(lang), { reply_markup: playAgain("gm:coin", [], lang) });
    return;
  }
  if (name === "ball") {
    await tg.sendMessage(env, chatId, await eightBallText(env, chatId, args, lang), { parse_mode: "HTML", reply_markup: playAgain("gm:ball", [], lang) });
    return;
  }
  if (name === "wyr") {
    const pair = await wyrPair(env, chatId, lang);
    const sent = await tg.sendMessage(env, chatId, wyrText(pair, lang), { parse_mode: "HTML", reply_markup: wyrKeyboard(lang) });
    const sentId = firstMessageId(sent);
    if (sentId) await storePut(env, `wyr:${chatId}:${sentId}`, { a: [], b: [], pair }, 86400);
    return;
  }
  if (name === "guess") {
    await startGuess(env, chatId, message.from || {}, lang);
    return;
  }
  await gameCommand(message, env, "");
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
  const lang = await chatLang(env, chatId);
  const header = question.ai ? t(lang, "quiz.ai") : t(lang, "quiz.title");
  const sent = await tg.sendMessage(env, chatId, `${header}\n${escapeHtml(question.q)}\n\n${t(lang, "quiz.first")}`, {
    parse_mode: "HTML",
    reply_markup: { inline_keyboard: [...quizKeyboard(options), [{ text: "🎮 Games", callback_data: "gm:menu" }]] },
  });
  const messageId = firstMessageId(sent);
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
    if (lower !== "ai") {
      const local = quizQuestions(langOf(settings));
      const pick = local[Math.floor(Math.random() * local.length)];
      await postQuiz(env, chatId, { q: pick.q, correct: pick.correct, wrongs: pick.wrongs, ai: false }, settings.ai.provider);
      return;
    }
    const out = await safeAI(env, chatId, () => makeQuiz(env, { preferred: settings.ai.provider, lang: langOf(settings) }));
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
  const lang = langOf(settings);
  const lines = rows.slice(0, 10).map((r, i) => `${i + 1}. ${escapeHtml(r.name)} - ${r.score}`);
  const own = rows.findIndex((r) => String(r.id) === String(askerId));
  return [
    t(lang, "board.title"),
    ...(lines.length ? lines : [t(lang, "board.empty")]),
    "",
    own >= 0 ? t(lang, "board.you", { rank: own + 1, points: rows[own].score }) : t(lang, "board.none"),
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

async function gameCommand(message, env, args) {
  const chatId = message.chat.id;
  if (/^stop$/i.test(args)) {
    await storeDel(env, `game:${chatId}`);
    await tg.sendMessage(env, chatId, "Round stopped.", replyParams(message));
    return;
  }
  const lang = await chatLang(env, chatId);
  // The word to unscramble has to be a word in the chat's own language.
  const bank = scrambleWords(lang);
  const word = bank[Math.floor(Math.random() * bank.length)];
  await storePut(env, `game:${chatId}`, { answer: word, expiresAt: Date.now() + 5 * 60000 }, 600);
  await tg.sendMessage(env, chatId, t(lang, "scramble.start", { word: scramble(word).toUpperCase() }), {
    parse_mode: "HTML",
    reply_markup: playAgain("gm:word", [], lang),
  });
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
  const wLang = await chatLang(env, chatId);
  await tg.sendMessage(env, chatId, t(wLang, "scramble.win", { word: escapeHtml(game.answer), name: escapeHtml(displayName(user)), streak }), {
    parse_mode: "HTML",
    reply_markup: playAgain("gm:word", [], wLang),
  }).catch(() => {});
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
    xp = await xpTotal(env, chatId, user.id);
    rep = Number((await env.STATE.get(`rep:${chatId}:${user.id}`)) || 0);
  }
  const stored = await storeGet(env, `role:${chatId}:${user.id}`);
  const role = stored && stored.role ? stored.role : "";
  const level = levelFor(xp);
  const next = xpForLevel(level + 1);
  const prev = xpForLevel(level);
  const pct = next > prev ? Math.min(100, Math.round(((xp - prev) / (next - prev)) * 100)) : 0;
  const filled = Math.round(pct / 10);
  return [
    boldTitle(displayName(user)),
    STYLE_RULE,
    `Level ${level} - ${xp} XP`,
    deco(EMOJI.progress, `[${"=".repeat(filled)}${"-".repeat(10 - filled)}] ${pct}% to level ${level + 1}`),
    deco(EMOJI.togo, `${Math.max(0, next - xp)} XP to go.`),
    deco(EMOJI.tell, `Rep: ${rep}`),
    deco(EMOJI.wallet, `Coins: ${Number(((await ecoGet(env, chatId)).users[String(user.id)] || {}).coins || 0)}`),
    ...(role ? [deco(EMOJI.role, `Role: ${escapeHtml(role)}`)] : []),
  ].join("\n");
}

// XP is scored in the isolate and written in batches. It used to cost two KV
// writes per award (a cooldown key and the score) against a free tier of 1,000
// writes a day, which one busy evening in a real group clears. The score now
// lives in memory and is written when that user has scored ten times, or when
// the isolate has not flushed for fifteen minutes, or when forty users are
// waiting, whichever comes first. A flush lost to an eviction costs a few XP
// points and nothing else.
const XP_FLUSH_MS = 15 * 60 * 1000; // a quiet isolate still writes every 15 minutes
const XP_PER_USER_FLUSH = 10; // a chatty user is written every ten awards
const XP_FLUSH_MAX = 40; // or once forty users are waiting
const xpMemory = new Map(); // xp:<chat>:<user> -> { base, pending, at, dirty }
let xpLastFlush = 0;

// The score as this isolate knows it: what KV holds plus whatever this isolate
// has scored but not yet written. Reading KV every time keeps an admin reset or
// another isolate's flush visible; the read is cheap next to the write it saves.
async function xpTotal(env, chatId, userId) {
  const key = `xp:${chatId}:${userId}`;
  const held = xpMemory.get(key) || { base: 0, pending: 0, awards: 0, at: 0, dirty: false };
  let stored = held.base;
  try {
    if (env.STATE) {
      const raw = await env.STATE.get(key);
      const parsed = Number(raw || 0);
      if (Number.isFinite(parsed)) stored = parsed;
    }
  } catch {
    stored = held.base;
  }
  // A stored score that moved without us means someone else wrote it: an admin
  // reset, or another isolate's flush. Our cached cooldown is stale then, so
  // drop it and score this message normally.
  if (stored !== held.base && held.pending === 0) held.at = 0;
  held.base = stored;
  xpMemory.set(key, held);
  return held.base + held.pending;
}

async function flushXp(env) {
  if (!env || !env.STATE || typeof env.STATE.put !== "function") return;
  // The day counters ride the same flush, so they cost no write of their own.
  await flushStats(env).catch(() => {});
  const due = [...xpMemory.entries()].filter(([, row]) => row.dirty);
  if (!due.length) return;
  xpLastFlush = Date.now();
  for (const [key, row] of due) {
    const value = row.base + row.pending;
    row.dirty = false;
    try {
      await env.STATE.put(key, String(value));
      row.base = value;
      row.pending = 0;
      row.awards = 0;
    } catch {
      row.dirty = true; // keep it for the next flush instead of dropping it
    }
  }
}

async function awardXp(env, chatId, user, settings) {
  if (!env.STATE || !settings.xp || settings.xp.enabled === false) return;
  const key = `xp:${chatId}:${user.id}`;
  const now = Date.now();
  const cooldown = Number(settings.xp.cooldownSeconds || 60) * 1000;
  const current = await xpTotal(env, chatId, user.id);
  const row = xpMemory.get(key);
  if (now - row.at < cooldown) return;
  row.at = now;
  const gain = Number(settings.xp.perMessage || 5);
  row.pending += gain;
  row.awards += 1;
  row.dirty = true;
  const before = levelFor(current);
  const after = levelFor(current + gain);
  if (after > before) await grantRole(env, chatId, user, after, settings).catch(() => {});
  const dirty = [...xpMemory.values()].filter((entry) => entry.dirty).length;
  if (row.awards >= XP_PER_USER_FLUSH || dirty >= XP_FLUSH_MAX || now - xpLastFlush >= XP_FLUSH_MS) {
    await flushXp(env).catch(() => {});
  }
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
  await indexAdd(env, key);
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

  const known = ["bs:", "set:", "menu:", "gm:", "st:", "cap:", "g2:", "qz:", "ch:", "clr:", "sg:", "ttt:", "uno:", "mf:", "ak:", "rps:", "td:", "jk:", "rb:", "pr:", "lg:", "lang:"].some((prefix) => data.startsWith(prefix));
  if (!chatId || !known) {
    await tg.answerCallbackQuery(env, query.id);
    return;
  }

  // Owner only, and silent for anyone else: a wrong tap gets nothing back.
  if (data === "bs:csv") {
    const owner = String((await ownerId(env).catch(() => "")) || "");
    const privateChat = query && query.message && query.message.chat && query.message.chat.type === "private";
    if (!owner || String(userId) !== owner || !privateChat || String(chatId) !== owner) {
      await tg.answerCallbackQuery(env, query.id);
      return;
    }
    await tg.answerCallbackQuery(env, query.id, csvWorkingNote);
    const file = await statsCsv(env).catch(() => null);
    if (!file) {
      await tg.sendMessage(env, chatId, csvFailedNote).catch(() => {});
      return;
    }
    await tg.sendDocumentBytes(env, chatId, file.bytes, { filename: file.filename, caption: file.caption }).catch(() => {});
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

  if (data.startsWith("g2:a:")) {
    const index = Number(data.slice(5));
    const key = `g2:${chatId}:${messageId}`;
    const entry = await storeGet(env, key);
    const gLang = await chatLang(env, chatId);
    if (!entry) {
      await tg.answerCallbackQuery(env, query.id, g(gLang, "answer_no"));
      return;
    }
    const chosen = (entry.options || [])[index];
    const ok = String(chosen) === String(entry.answer);
    await tg.answerCallbackQuery(env, query.id, ok ? `✅ ${g(gLang, "answer_ok")}` : `❌ ${g(gLang, "answer_no")}`);
    if (!ok) return;
    await storeDel(env, key);
    const who = (query.from && (query.from.first_name || query.from.username)) || "";
    await tg.sendMessage(env, chatId, `🎉 ${escapeHtml(who)}: ${g(gLang, "answer_ok")} \u2014 <b>${escapeHtml(String(entry.answer))}</b>`, {
      parse_mode: "HTML",
      reply_parameters: { message_id: messageId, allow_sending_without_reply: true },
    }).catch(() => {});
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
    const qLang = await chatLang(env, chatId);
    if (!entry) {
      await tg.answerCallbackQuery(env, query.id, t(qLang, "quiz.closed"));
      return;
    }
    if (entry.winner) {
      await tg.answerCallbackQuery(env, query.id, t(qLang, "quiz.taken"));
      return;
    }
    if (index !== entry.correct) {
      await tg.answerCallbackQuery(env, query.id, t(qLang, "quiz.wrong"));
      return;
    }
    const user = query.from || {};
    entry.winner = user.id;
    if (env.STATE) await env.STATE.put(key, JSON.stringify(entry), { expirationTtl: 3600 });
    await addPoint(env, chatId, user.id, displayName(user));
    await tg.answerCallbackQuery(env, query.id, t(qLang, "quiz.correct"));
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

  if (data.startsWith("ak:")) {
    const lang = await chatLang(env, chatId);
    const key = data.slice(3);
    const action = key === "y" ? "yes" : key === "n" ? "no" : key === "m" ? "maybe" : key;
    const out = await akinatorAct(env, chatId, lang, action);
    await tg.answerCallbackQuery(env, query.id, out.alert ? out.alert.slice(0, 190) : undefined, Boolean(out.alert));
    if (out.text) {
      await tg.sendMessage(env, chatId, out.text, { parse_mode: "HTML", reply_markup: out.buttons ? { inline_keyboard: out.buttons } : undefined }).catch(() => {});
    }
    return;
  }

  if (data.startsWith("mf:")) {
    const from = query.from || {};
    const parts = data.split(":");
    const key = parts[1] || "";
    const action = key === "k" ? "kill" : key === "d" ? "save" : key === "x" ? "check" : key === "v" ? "vote" : key;
    let isAdmin = false;
    if (action === "stop") isAdmin = isAdminMember(await getMember(env, chatId, from.id, tg.getChatMember).catch(() => null));
    const out = await mafiaAct(env, chatId, { ...from, isAdmin }, action, parts[2] || "");
    await tg.answerCallbackQuery(env, query.id, out.alert ? out.alert.slice(0, 190) : undefined, Boolean(out.alert));
    if (out.text) {
      await tg.sendMessage(env, chatId, out.text, { parse_mode: "HTML", reply_markup: out.buttons ? { inline_keyboard: out.buttons } : undefined }).catch(() => {});
    }
    return;
  }

  if (data.startsWith("uno:")) {
    const from = query.from || {};
    let isAdmin = false;
    const action = data.slice(4);
    if (action === "stop") isAdmin = isAdminMember(await getMember(env, chatId, from.id, tg.getChatMember).catch(() => null));
    const out = await unoAct(env, chatId, { ...from, isAdmin }, action, "");
    await tg.answerCallbackQuery(env, query.id, out.alert ? out.alert.slice(0, 190) : undefined, Boolean(out.alert && action === "hand"));
    if (out.text) {
      await tg.sendMessage(env, chatId, out.text, { parse_mode: "HTML", reply_markup: out.buttons ? { inline_keyboard: out.buttons } : undefined }).catch(() => {});
      if (out.winner) await awardUnoWin(env, chatId, from);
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
      const again = { text: kind === "joke" ? "Another joke" : "Another one", callback_data: `jk:${kind}` };
      const row = kind === "joke" ? [again, { text: "🤖 AI joke", callback_data: "gm:aijoke" }] : [again];
      await editMessageSafe(env, chatId, messageId, `😂 ${escapeHtml(body)}`, {
        reply_markup: { inline_keyboard: [row] },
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
      await tg.answerCallbackQuery(env, query.id, t(await chatLang(env, chatId), "err.admins"));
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

  if (data === "st:post") {
    const chatType = query.message.chat.type;
    const statsMember = chatType === "private" ? null : await getMember(env, chatId, userId, tg.getChatMember);
    if (chatType !== "private" && !isAdminMember(statsMember)) {
      await tg.answerCallbackQuery(env, query.id, t(await chatLang(env, chatId), "err.admins"));
      return;
    }
    await tg.answerCallbackQuery(env, query.id);
    await tg.sendMessage(env, chatId, await statsText(env, chatId), { parse_mode: "HTML" });
    return;
  }

  if (data.startsWith("gm:")) {
    // The arcade is open to everyone, in a group and in her DM.
    const action = data.slice(3);
    const settings = await getSettings(env, chatId);
    const lang = langOf(settings);
    const voter = query.from || {};
    const fake = {
      chat: query.message.chat,
      from: query.from,
      message_id: query.message.message_id,
      date: Math.floor(Date.now() / 1000),
    };

    if (action === "wyr:a" || action === "wyr:b") {
      const side = action.slice(-1);
      const key = `wyr:${chatId}:${messageId}`;
      const tally = (await storeGet(env, key)) || { a: [], b: [], pair: null };
      const list = Array.isArray(tally[side]) ? tally[side] : [];
      if (!list.some((id) => String(id) === String(voter.id))) list.push(voter.id);
      tally[side] = list;
      await storePut(env, key, tally, 86400);
      const yes = (tally.a || []).length;
      const no = (tally.b || []).length;
      await tg.answerCallbackQuery(env, query.id, `🅰️ ${yes} · 🅱️ ${no}`).catch(() => {});
      if (messageId) {
        const base = Array.isArray(tally.pair) && tally.pair.length === 2 ? wyrText(tally.pair, lang) : String(query.message.text || "");
        await editMessageSafe(env, chatId, messageId, `${base}\n🅰️ ${yes} · 🅱️ ${no}`, {
          parse_mode: "HTML",
          reply_markup: wyrKeyboard(lang),
        }).catch(() => {});
      }
      return;
    }

    await tg.answerCallbackQuery(env, query.id).catch(() => {});

    if (action === "menu") {
      await sendGameMenu(env, chatId, lang);
      return;
    }
    if (action === "dice") {
      await tg.sendMessage(env, chatId, rollDiceText("2", lang), { parse_mode: "HTML", reply_markup: playAgain("gm:dice", [], lang) });
      return;
    }
    if (action === "coin") {
      await tg.sendMessage(env, chatId, coinText(lang), { reply_markup: playAgain("gm:coin", [], lang) });
      return;
    }
    if (action === "ball") {
      await tg.sendMessage(env, chatId, await eightBallText(env, chatId, "", lang), { parse_mode: "HTML", reply_markup: playAgain("gm:ball", [], lang) });
      return;
    }
    if (action === "joke" || action === "aijoke") {
      const row = [[{ text: `🤖 ${t(lang, "btn.aijoke")}`, callback_data: "gm:aijoke" }]];
      const body =
        action === "joke" && lang === "en"
          ? `😂 ${escapeHtml(pickFrom(JOKES))}`
          : await jokeText(env, chatId, settings, lang);
      await tg.sendMessage(env, chatId, body, { parse_mode: "HTML", reply_markup: playAgain("gm:joke", row, lang) });
      return;
    }
    if (action === "wyr") {
      const pair = await wyrPair(env, chatId, lang);
      const sent = await tg.sendMessage(env, chatId, wyrText(pair, lang), { parse_mode: "HTML", reply_markup: wyrKeyboard(lang) });
      const sentId = firstMessageId(sent);
      if (sentId) await storePut(env, `wyr:${chatId}:${sentId}`, { a: [], b: [], pair }, 86400);
      return;
    }
    if (action === "guess") {
      await startGuess(env, chatId, voter, lang);
      return;
    }
    if (action === "board") {
      await tg.sendMessage(env, chatId, await leaderboardText(env, chatId, voter.id, settings), { parse_mode: "HTML" });
      return;
    }
    if (action === "quiz") {
      await quizCommand(fake, env, "", settings);
      return;
    }
    if (action === "aiquiz") {
      await quizCommand(fake, env, "ai", settings);
      return;
    }
    if (action === "word") {
      await gameCommand(fake, env, "", settings);
      return;
    }
    return;
  }

  if (data.startsWith("pr:")) {
    const member = query.message.chat.type === "private" ? null : await getMember(env, chatId, userId, tg.getChatMember);
    if (query.message.chat.type !== "private" && !isAdminMember(member)) {
      await tg.answerCallbackQuery(env, query.id, t(await chatLang(env, chatId), "err.admins"));
      return;
    }
    if (data === "pr:no") {
      await tg.answerCallbackQuery(env, query.id, "Cancelled.");
      if (messageId) await tg.deleteMessage(env, chatId, messageId).catch(() => {});
      return;
    }
    const parts = data.split(":");
    const targetId = Number(parts[1]);
    const count = Math.min(100, Math.max(1, Number(parts[2]) || 10));
    const entries = await readLog(env, chatId, 200);
    const ids = entries
      .filter((entry) => String(entry.userId) === String(targetId) && entry.id)
      .slice(-count)
      .map((entry) => entry.id);
    await tg.answerCallbackQuery(env, query.id, "Clearing.");
    let removed = 0;
    for (const id of ids) {
      try {
        await tg.deleteMessage(env, chatId, id);
        removed += 1;
      } catch {
        /* too old or already gone */
      }
    }
    await tg.sendMessage(env, chatId, `Purged ${removed} message(s). The rest were too old for me to touch.`).catch(() => {});
    return;
  }

  if (data === "lang:pick") {
    const lang = await chatLang(env, chatId);
    await tg.answerCallbackQuery(env, query.id);
    if (messageId) {
      await editMessageSafe(env, chatId, messageId, t(lang, "lang.choose"), {
        reply_markup: { inline_keyboard: langKeyboard(lang) },
      });
    }
    return;
  }

  if (data.startsWith("lg:")) {
    const code = String(data.slice(3)).toLowerCase();
    if (!isLang(code)) {
      await tg.answerCallbackQuery(env, query.id);
      return;
    }
    await saveSettings(env, chatId, { lang: code });
    invalidateChatLang(chatId);
    const meta = langMeta(code);
    await tg.answerCallbackQuery(env, query.id, t(code, "lang.set", { lang: meta.native })).catch(() => {});
    if (messageId) {
      await editMessageSafe(env, chatId, messageId, t(code, "lang.set", { lang: `${meta.flag} ${meta.native}` }), {
        reply_markup: { inline_keyboard: langKeyboard(code) },
      });
    }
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
    // Games are for everyone; the rest of the menu stays admin-only.
    if (!admin && view !== "games" && view !== "home") {
      await tg.answerCallbackQuery(env, query.id, t(await chatLang(env, chatId), "err.admins"));
      return;
    }
    const settings = await getSettings(env, chatId);
    await tg.answerCallbackQuery(env, query.id);
    if (messageId) {
      await editMessageSafe(env, chatId, messageId, menuText(view, settings), {
        parse_mode: "HTML",
        reply_markup: { inline_keyboard: menuKeyboard(view, settings, admin) },
      });
    }
    return;
  }

  if (!admin) {
    await tg.answerCallbackQuery(env, query.id, t(await chatLang(env, chatId), "err.admins"));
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
