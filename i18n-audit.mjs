// i18n-audit.mjs
// Measures how much of what the bot actually says is translated.
//
// It runs every command and every button callback through the real handlers in
// each of the ten languages, against a mock Telegram API, and then compares each
// outgoing line with the same line in English. A line that comes back identical
// to English, when the English line is real prose, is a gap: that is what the
// user sees when he switches the chat to Arabic and half the bot stays English.
//
//   node i18n-audit.mjs              full matrix, prints the table
//   node i18n-audit.mjs --json       machine readable
//   node i18n-audit.mjs --corpus     also dump every English line it saw
//
// Exit code 1 when any language is below the target, so `npm test` fails on a
// regression instead of waiting for someone to notice in the app.

import http from "node:http";
import fs from "node:fs";
import worker from "./index.js";
import { LANG_CODES } from "./i18n.js";
import { frameKey, PHRASES } from "./i18n-phrases.js";
import { needsTranslation } from "./i18n-extract.mjs";

const WANT_JSON = process.argv.includes("--json");
const WANT_CORPUS = process.argv.includes("--corpus");

const ADMIN_ID = 111;
const BOT_ID = 999;

// --- mock Telegram -----------------------------------------------------------

const calls = [];

function startMockTelegram() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => {
        body += c;
      });
      req.on("end", () => {
        const method = req.url.split("/").pop();
        let payload = {};
        try {
          payload = JSON.parse(body || "{}");
        } catch {
          payload = {};
        }
        calls.push({ method, payload });

        let result = { message_id: calls.length, chat: { id: payload.chat_id }, date: 0 };
        if (method === "getMe") result = { id: BOT_ID, is_bot: true, username: "astraea_bot", first_name: "Astraea" };
        if (method === "getChatMember") {
          const isAdmin = payload.user_id === ADMIN_ID;
          result = {
            status: isAdmin ? "administrator" : "member",
            user: { id: payload.user_id, is_bot: false, first_name: isAdmin ? "Admin" : "Member" },
            can_delete_messages: isAdmin,
            can_restrict_members: isAdmin,
            can_pin_messages: isAdmin,
            can_invite_users: isAdmin,
            can_change_info: isAdmin,
          };
        }
        if (method === "getChatAdministrators") result = [{ status: "creator", user: { id: ADMIN_ID, first_name: "Admin" } }];
        if (method === "getChatMemberCount") result = 42;
        if (method === "getChat") result = { id: payload.chat_id, type: "supergroup", title: "Audit Group" };
        if (method === "getUserProfilePhotos") result = { total_count: 0, photos: [] };
        if (method === "getFile") result = { file_id: payload.file_id, file_path: "voice/file_1.oga", file_size: 4096 };
        if (method === "answerCallbackQuery") result = true;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, result }));
      });
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

// --- mock outside world ------------------------------------------------------

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
}

function installFetchMock(realFetch) {
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.includes("127.0.0.1")) return realFetch(input, init);

    if (url.startsWith("https://api.groq.com") || url.startsWith("https://generativelanguage.googleapis.com")) {
      const payload = JSON.parse(init.body || "{}");
      const first = payload.messages && payload.messages[0] ? String(payload.messages[0].content) : "";
      if (first.includes("You classify one chat message")) {
        return json({ model: payload.model, choices: [{ message: { role: "assistant", content: "clean" } }] });
      }
      if (url.startsWith("https://generativelanguage.googleapis.com")) {
        return json({ candidates: [{ content: { parts: [{ text: "MOCK_AI_REPLY" }] } }] });
      }
      return json({ model: payload.model, choices: [{ message: { role: "assistant", content: "MOCK_AI_REPLY" } }] });
    }
    if (url.startsWith("https://text.pollinations.ai") || url.startsWith("https://api.llm7.io")) return json({}, 503);
    if (url.startsWith("https://translate.google.com/translate_tts")) {
      return new Response(new Uint8Array(3000), { status: 200, headers: { "content-type": "audio/mpeg" } });
    }
    if (url.startsWith("https://speech.platform.bing.com")) return new Response("no upgrade", { status: 400 });

    if (url.includes("feeds.bbci.co.uk") || url.includes("news.google.com")) {
      const item = (t, l) => `<item><title>${t}</title><link>${l}</link><pubDate>Mon, 07 Dec 2026 10:00:00 GMT</pubDate></item>`;
      return new Response(
        `<?xml version="1.0"?><rss><channel><title>News</title>${item("First headline today", "https://example.com/1")}${item("Second headline today", "https://example.com/2")}</channel></rss>`,
        { status: 200, headers: { "content-type": "text/xml" } }
      );
    }
    if (url.includes("query1.finance.yahoo.com")) {
      return json({ chart: { result: [{ meta: { symbol: "AAPL", regularMarketPrice: 349.46, chartPreviousClose: 354, regularMarketTime: 1796000000, currency: "USD" } }] } });
    }
    if (url.includes("openlibrary.org")) {
      return json({ docs: [{ title: "Pride and Prejudice", author_name: ["Jane Austen"], first_publish_year: 1813, key: "/works/OL66554W" }] });
    }
    if (url.includes("export.arxiv.org")) {
      return new Response(
        `<?xml version="1.0"?><feed><entry><title>Visual Attention Network</title><id>http://arxiv.org/abs/2202.09741v5</id><published>2022-02-20T00:00:00Z</published></entry></feed>`,
        { status: 200, headers: { "content-type": "text/xml" } }
      );
    }
    if (url.includes("store.steampowered.com")) {
      return json({ specials: { items: [{ id: 108600, name: "Project Zomboid", discount_percent: 40, final_price: 1499 }] } });
    }
    if (url.includes("earthquake.usgs.gov")) {
      return json({ features: [{ properties: { mag: 6.4, place: "Fiji region", time: 1796000000000 } }] });
    }
    if (url.includes("date.nager.at")) {
      return json([{ date: "2027-01-07", localName: "Christmas", name: "Christmas Day" }]);
    }
    if (url.includes("quickchart.io")) return new Response(new Uint8Array(500), { status: 200, headers: { "content-type": "image/png" } });
    if (url.includes("api.github.com/search")) {
      return json({ items: [{ full_name: "AstrBotDevs/AstrBot", stargazers_count: 48098, description: "AI agent framework", html_url: "https://github.com/AstrBotDevs/AstrBot" }] });
    }
    if (url.includes("itunes.apple.com")) return json({ results: [{ collectionName: "History Podcast", artistName: "Someone" }] });
    if (url.includes("api.dictionaryapi.dev")) {
      return json([{ word: "serendipity", phonetic: "/s/", meanings: [{ partOfSpeech: "noun", definitions: [{ definition: "a happy accident" }], synonyms: ["chance"] }] }]);
    }
    if (url.includes(".wikipedia.org/api/rest_v1/page/summary/")) {
      return json({ title: "Cairo", extract: "Cairo is the capital of Egypt.", content_urls: { desktop: { page: "https://en.wikipedia.org/wiki/Cairo" } } });
    }
    if (url.startsWith("https://uselessfacts.jsph.pl")) return json({ text: "Honey never spoils." });
    if (url.startsWith("https://zenquotes.io")) return json([{ q: "Stay hungry.", a: "Stewart Brand" }]);
    if (url.startsWith("http://ip-api.com")) return json({ status: "success", query: "8.8.8.8", country: "United States", city: "Mountain View", isp: "Google LLC" });
    if (url.startsWith("https://rdap.org/domain/")) {
      return json({ ldhName: "EXAMPLE.COM", status: ["active"], events: [{ eventAction: "registration", eventDate: "1995-08-14T04:00:00Z" }], entities: [] });
    }
    if (url.startsWith("https://open.er-api.com")) return json({ result: "success", base_code: "USD", rates: { USD: 1, EGP: 50.5 } });
    if (url.includes("sunrise-sunset.org")) return json({ results: { sunrise: "2026-12-08T04:38:00+00:00", sunset: "2026-12-08T14:55:00+00:00", day_length: 37020 } });
    if (url.includes("nominatim.openstreetmap.org") || url.includes("geocode.maps.co")) {
      return json([{ lat: "30.0444", lon: "31.2357", display_name: "Cairo, Egypt", address: { country: "Egypt" } }]);
    }
    if (url.includes("router.project-osrm.org") || url.includes("api.openrouteservice.org")) {
      return json({ routes: [{ distance: 218000, duration: 8760 }], code: "Ok" });
    }
    return json({ error: "not mocked" }, 503);
  };
}

// --- harness -----------------------------------------------------------------

const env = {
  TELEGRAM_BOT_TOKEN: "TEST:TOKEN",
  GROQ_API_KEY: "gsk_test",
  GEMINI_API_KEY: "gm_test",
  SHOW_DIAGNOSTICS: "0",
  TTS_CHECK_KEY: "audit",
};

function makeKv() {
  const map = new Map();
  return {
    _map: map,
    async get(key) {
      return map.has(key) ? map.get(key) : null;
    },
    async put(key, value) {
      map.set(key, value);
    },
    async delete(key) {
      map.delete(key);
    },
    async list({ prefix = "" } = {}) {
      return { keys: [...map.keys()].filter((k) => k.startsWith(prefix)).sort().map((name) => ({ name })), list_complete: true };
    },
  };
}

let updateId = 1000;

async function sendUpdate(update) {
  const pending = [];
  const ctx = { waitUntil: (p) => pending.push(p) };
  const res = await worker.fetch(
    new Request("https://example.workers.dev/telegram/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(update),
    }),
    env,
    ctx
  );
  await Promise.all(pending);
  return res;
}

function textUpdate(chat, text, from) {
  return {
    update_id: (updateId += 1),
    message: { message_id: (updateId += 1), date: Math.floor(Date.now() / 1000), chat, from, text },
  };
}

function cbUpdate(chat, data, from) {
  return {
    update_id: (updateId += 1),
    callback_query: { id: `cb${updateId}`, from, data, message: { message_id: (updateId += 1), date: Math.floor(Date.now() / 1000), chat, text: "" } },
  };
}

const OUT_METHODS = new Set(["sendMessage", "editMessageText", "sendPhoto", "sendVoice", "sendAudio", "answerCallbackQuery", "editMessageCaption"]);

function drain(from) {
  const out = [];
  for (const call of calls.slice(from)) {
    if (!OUT_METHODS.has(call.method)) continue;
    const p = call.payload || {};
    const body = p.text || p.caption || (call.method === "answerCallbackQuery" ? p.text : "") || "";
    const buttons = [];
    const rows = p.reply_markup && p.reply_markup.inline_keyboard ? p.reply_markup.inline_keyboard : [];
    for (const row of rows) for (const b of row) if (b && b.text) buttons.push(b.text);
    if (body || buttons.length) out.push({ body: String(body || ""), buttons, chatId: p.chat_id });
  }
  return out;
}

// --- what to run -------------------------------------------------------------

const src = fs.readFileSync(new URL("./index.js", import.meta.url), "utf8");

function setFromSource(file, name) {
  const text = fs.readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
  const m = new RegExp(`const ${name} = new Set\\(\\[([\\s\\S]*?)\\]\\)`).exec(text);
  if (!m) return [];
  return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
}

// Arguments that make each command reach its success path rather than its
// usage error. Anything missing runs bare, which is still a line worth reading.
const ARGS = {
  stock: "AAPL",
  define: "serendipity",
  wiki: "Cairo",
  convert: "10 usd to egp",
  calc: "2+2*3",
  color: "#ff8800",
  pass: "16",
  base64: "encode hello",
  json: '{"a":1}',
  timezone: "Cairo",
  qr: "https://example.com",
  synonym: "happy",
  ip: "8.8.8.8",
  rdap: "example.com",
  todo: "buy milk",
  timer: "5m tea",
  pomodoro: "start",
  summarize: "The quick brown fox jumps over the lazy dog and keeps running far away.",
  rewrite: "hello there friend how are you doing today",
  grammar: "he go to school yesterday",
  caption: "a photo of a cat on a sofa",
  hashtags: "sunset at the beach",
  email: "ask for a day off",
  prompt: "write a blog post about coffee",
  news: "",
  recipe: "chicken",
  lyrics: "Coldplay Yellow",
  steam: "",
  quake: "",
  holiday: "EG",
  sun: "Cairo, Egypt",
  distance: "Cairo, Egypt to Alexandria, Egypt",
  map: "Cairo, Egypt",
  arxiv: "attention",
  periodic: "Fe",
  ebook: "pride and prejudice",
  github: "telegram bot",
  graph: "x^2-3x",
  quiz: "",
  wyr: "",
  ball: "will it rain",
  guess: "50",
  scramble: "hello",
  remind: "5m tea",
  ban: "",
  mute: "",
  warn: "",
  welcome: "",
  setwelcome: "Welcome {name}",
  antilink: "",
  antispam: "",
  warnlimit: "3",
  setflood: "10 10",
  filter: "badword",
  note: "note1 hello",
  poll: "Tea or coffee",
  rules: "",
  report: "this is spam",
  id: "",
  info: "",
  admin: "",
  promote: "",
  demote: "",
  kick: "",
  pin: "",
  unpin: "",
  purge: "",
  del: "",
  stats: "",
  help: "",
  start: "",
  lang: "",
  ai: "hello there",
  ask: "what is the capital of Egypt",
  translate: "hello",
  tts: "hello there",
  voice: "hello there",
  encrypt: "hello group | hunter2",
  decrypt: "badpayload | hunter2",
  unshort: "https://t.co/xyz",
};

function scenarios() {
  const list = [];
  const seen = new Set();
  const add = (name, payload) => {
    const key = `${payload.cb || ""}|${payload.text || ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    list.push({ name, ...payload });
  };

  const groups = [
    ["moderation", setFromSource("index.js", "MODERATION_WORDS")],
    ["naked", setFromSource("index.js", "NAKED_WORDS")],
    ["optional", setFromSource("index.js", "OPTIONAL_WORDS")],
    ["freetext", setFromSource("index.js", "FREETEXT_WORDS")],
    ["tools", setFromSource("toolkit.js", "TOOL_WORDS")],
    ["media", setFromSource("toolkit-media.js", "TOOL2_WORDS")],
    ["games", [...setFromSource("index.js", "GAME_WORD_COMMANDS")]],
  ];
  for (const [kind, words] of groups) {
    for (const word of words) {
      const arg = Object.prototype.hasOwnProperty.call(ARGS, word) ? ARGS[word] : "";
      add(`${kind}:${word}`, { text: arg ? `${word} ${arg}` : word });
    }
  }
  // Commands with arguments that are not bare words.
  for (const [word, arg] of Object.entries(ARGS)) {
    if (!arg) continue;
    add(`arg:${word}`, { text: `${word} ${arg}` });
  }
  // Unknown input and the AI path.
  add("unknown", { text: "zzz qqq" });
  add("slash-help", { text: "/help" });
  add("slash-start", { text: "/start" });

  // Every inline button the code can send.
  const cbs = new Set([...src.matchAll(/callback_data: "([^"]+)"/g)].map((m) => m[1]));
  for (const data of cbs) add(`cb:${data}`, { cb: data });
  // Game and answer callbacks that carry a value.
  for (const data of ["gm:wyr:a", "gm:wyr:b", "sg:y", "sg:n", "clr:yes", "clr:no", "pr:yes", "pr:no", "rb:yes", "rb:no", "td:truth", "td:dare", "lang:pick"]) {
    add(`cb:${data}`, { cb: data });
  }
  return list;
}

// --- scoring -----------------------------------------------------------------

// Words that only show up in English prose. Used to decide whether an English
// line is something a translator has to touch, as opposed to a number, a URL,
// an emoji or a brand name that reads the same everywhere.
const EN_STRONG = new Set(
  ("the and your you yours is are was were this that these those with from not have has will would can could should please sorry here there what when where who why how all any more only just also very about after before again into over under between our their they them we my me it its of to in on at by for do does did be been being if or but so than then up down out off no yes ok okay thanks thank hello hi hey wrong error try use set add remove list help menu back close done ready now soon today tomorrow name message group chat admin settings games pick send reply keep turn").split(" ")
);

function stripNoise(line) {
  return String(line)
    .replace(/<[^>]*>/g, " ")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{2190}-\u{21FF}]/gu, " ")
    .replace(/[0-9]+([.,:][0-9]+)*/g, " ")
    .replace(/[^\p{L}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalize(line) {
  return String(line).replace(/\s+/g, " ").trim();
}

function isMockLine(line) {
  return /MOCK_AI_REPLY|Reply from Groq|Reply from Gemini/.test(line);
}

// --- run ---------------------------------------------------------------------

const mock = await startMockTelegram();
const port = mock.address().port;
env.TELEGRAM_API_BASE = `http://127.0.0.1:${port}`;
installFetchMock(globalThis.fetch);
env.STATE = makeKv();

const SCEN = scenarios();
// SEEDED RANDOM: the scenarios pick jokes, dares, quiz questions and scramble
// words at random, so an unseeded run sees a different slice every time. With a
// fixed seed the corpus is the same list on every run, which is what makes a
// prune against it safe. AUDIT_SEED=0 turns it off.
const SEED = Number(process.env.AUDIT_SEED || 20261208);
if (SEED) {
  let state = SEED >>> 0;
  Math.random = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

const LANG_LIST = LANG_CODES;

function chatFor(langIndex, kind) {
  return kind === "group"
    ? { id: -1001200000000 - langIndex, type: "supergroup", title: "Audit Group" }
    : { id: 700000 + langIndex, type: "private" };
}

const ADMIN = { id: ADMIN_ID, is_bot: false, first_name: "Admin" };

// Collect the outgoing lines for one scenario in one chat.
async function runScenario(scenario, chat) {
  const before = calls.length;
  const update = scenario.cb ? cbUpdate(chat, scenario.cb, ADMIN) : textUpdate(chat, scenario.text, ADMIN);
  try {
    await sendUpdate(update);
  } catch (err) {
    return [{ body: `THREW: ${String((err && err.message) || err).slice(0, 120)}`, buttons: [] }];
  }
  return drain(before);
}

const report = { languages: {}, corpus: new Set(), leaks: {}, scenarios: SCEN.length };

for (let i = 0; i < LANG_LIST.length; i += 1) {
  const lang = LANG_LIST[i];
  const groupChat = chatFor(i, "group");
  const privateChat = chatFor(i, "private");

  // Set the language the way a person does: the picker callback.
  await sendUpdate(textUpdate(groupChat, "setflood 999 10", ADMIN));
  await sendUpdate(cbUpdate(groupChat, `lg:${lang}`, ADMIN));
  await sendUpdate(cbUpdate(privateChat, `lg:${lang}`, ADMIN));

  const lines = [];
  for (const scenario of SCEN) {
    for (const [kind, chat] of [["group", groupChat], ["private", privateChat]]) {
      const out = await runScenario(scenario, chat);
      for (const item of out) {
        // A line sent to a different chat (a ticket going to an admin's DM) is
        // that chat's language, not this one's, so it is not counted here.
        if (String(item.chatId) !== String(chat.id)) continue;
        for (const body of [item.body, ...item.buttons]) {
          if (!body) continue;
          for (const line of String(body).split("\n")) {
            const clean = normalize(line);
            if (!clean) continue;
            lines.push({ scenario: scenario.name, kind, line: clean });
          }
        }
      }
    }
  }
  report.languages[lang] = lines;
  // Only the English run feeds the phrase table: the other runs are already
  // translated, and harvesting them would make Spanish lines into "English"
  // keys that then get translated again.
  if (lang === "en") for (const row of lines) report.corpus.add(row.line);
}

// English baseline: the same scenarios in the en run.
const baseline = report.languages.en || [];

// Align by scenario+kind+position so a line can be compared with its English twin.
function indexBy(lines) {
  const map = new Map();
  for (const row of lines) {
    const key = `${row.scenario}|${row.kind}`;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(row.line);
  }
  return map;
}

const enIndex = indexBy(baseline);

// Scoring is set based, not position based: a translated block can wrap its
// lines differently, which would shift every later line and fake a leak. A leak
// is an English line that is still sitting verbatim in the other language's
// output for the same scenario.
const table = [];
const allLeaks = {};
const allIdentical = {};

for (const lang of LANG_LIST) {
  const langIndex = indexBy(report.languages[lang] || []);
  let needs = 0;
  let leaked = 0;
  let neutral = 0;
  let identical = 0;
  const leaks = [];
  for (const [key, enLines] of enIndex) {
    const seen = new Set(langIndex.get(key) || []);
    for (const en of enLines) {
      if (isMockLine(en)) continue;
      if (!needsTranslation(en, true)) {
        neutral += 1;
        continue;
      }
      needs += 1;
      if (seen.has(en)) {
        // The table may translate a line to itself on purpose ("Anti-spam",
        // "Admin", a command usage line). That is a decision, not a gap.
        const row = PHRASES[frameKey(en)];
        if (row && row[lang]) {
          identical += 1;
          (allIdentical[lang] || (allIdentical[lang] = [])).push({ scenario: key, english: en, translated: row[lang] });
          continue;
        }
        leaked += 1;
        leaks.push({ scenario: key, english: en });
      }
    }
  }
  const pct = needs ? Math.round(((needs - leaked) / needs) * 1000) / 10 : 100;
  table.push({ lang, needs, translated: needs - leaked, neutral, identical, percent: pct, leaks: leaks.length });
  allLeaks[lang] = leaks;
}

const worst = Object.entries(allLeaks)
  .filter(([lang]) => lang !== "en")
  .map(([lang, leaks]) => [lang, leaks]);

if (WANT_JSON) {
  console.log(JSON.stringify({ table, scenarios: SCEN.length, sample: Object.fromEntries(worst.map(([l, v]) => [l, v.slice(0, 40)])) }, null, 2));
} else {
  console.log(`scenarios: ${SCEN.length} (each run in a group and a private chat)`);
  console.log("");
  console.log("lang  translated/needed   coverage  leaks  same-by-design  neutral");
  for (const row of table) {
    const pad = (s, n) => String(s).padEnd(n);
    console.log(`${pad(row.lang, 4)}  ${pad(`${row.translated}/${row.needs}`, 16)}  ${pad(`${row.percent}%`, 8)}  ${pad(row.leaks, 5)}  ${pad(row.identical, 15)}  ${row.neutral}`);
  }
  const ar = allLeaks.ar || [];
  if (ar.length) {
    console.log("\nArabic, still English (first 25):");
    for (const leak of ar.slice(0, 25)) console.log(`  [${leak.scenario}] ${leak.english.slice(0, 110)}`);
  }
}

const SHOW = process.argv.includes("--show") ? process.argv[process.argv.indexOf("--show") + 1] : "";
if (SHOW) {
  for (const lang of ["en", "ar"]) {
    const [showName, showKind] = SHOW.split("|");
    const rows = (report.languages[lang] || []).filter((row) => row.scenario === showName && (!showKind || row.kind === showKind));
    console.log(`\n=== ${lang} ${SHOW} ===`);
    for (const row of rows) console.log(`  ${row.kind} | ${row.line}`);
  }
}

// Every English line the scenarios printed, translated or not: this is the
// definition of "what the bot prints", and the only safe basis for a prune.
if (WANT_CORPUS) {
  const enLines = [...new Set((report.languages.en || []).map((row) => row.line))].sort();
  fs.writeFileSync("/tmp/i18n-en-lines.json", JSON.stringify(enLines, null, 2));
  console.log(`english lines printed: ${enLines.length}`);
}

if (WANT_CORPUS) {
  const corpus = [...report.corpus].filter((line) => needsTranslation(line) && !isMockLine(line)).sort();
  fs.writeFileSync("/tmp/i18n-corpus.json", JSON.stringify(corpus, null, 2));
  fs.writeFileSync("/tmp/i18n-identical.json", JSON.stringify(allIdentical, null, 2));
  fs.writeFileSync("/tmp/i18n-leaks.json", JSON.stringify(allLeaks, null, 2));
  console.log(`\ncorpus: ${corpus.length} English lines -> /tmp/i18n-corpus.json`);
}

mock.close();

const failing = table.filter((row) => row.lang !== "en" && row.percent < 100);
process.exit(failing.length ? 1 : 0);
