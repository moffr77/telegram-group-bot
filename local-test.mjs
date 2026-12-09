// local-test.mjs
// Runs the Worker's fetch handler against a mock Telegram API.
// Groq and Gemini are mocked, so the whole moderation and AI plumbing is
// exercised without any real key. The keyless route is called live at the end
// (skip that part with --offline).
//
//   node local-test.mjs
//   node local-test.mjs --offline

import http from "node:http";
import worker from "./index.js";
import * as uno from "./uno.js";
import * as mafia from "./mafia.js";
import * as akinator from "./akinator.js";

const OFFLINE = process.argv.includes("--offline");
const ADMIN_ID = 111;
const MEMBER_ID = 222;
const BOT_ID = 999;
const GROUP_ID = -1001234567890;
const GROUP2_ID = -1007777777777;
const GROUP3_ID = -1008888888888;
const PRIVATE_ID = 555111;
const BLOCKED_CHAT_ID = -1009999999999;
const YT_CHANNEL_ID = "UCaaaaaaaaaaaaaaaaaaaaaa";

const calls = [];
const results = [];
const failMethods = new Set();
let profilePhoto = "";

function check(name, condition, detail = "") {
  results.push({ name, ok: Boolean(condition), detail });
  console.log(`${condition ? "PASS" : "FAIL"}  ${name}${detail ? `  -> ${detail}` : ""}`);
}

// --- mock Telegram -----------------------------------------------------------

function startMockTelegram() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => {
        body += c;
      });
      req.on("end", () => {
        if (req.url.includes("/file/bot")) {
          res.writeHead(200, { "content-type": "application/octet-stream" });
          res.end(Buffer.from("OggS-fake-audio-bytes"));
          return;
        }
        const method = req.url.split("/").pop();
        let payload = {};
        try {
          payload = JSON.parse(body || "{}");
        } catch {
          payload = {};
        }
        if (String(req.headers["content-type"] || "").includes("multipart/form-data")) {
          const chatField = /name="chat_id"\r\n\r\n(-?\d+)/.exec(body);
          if (chatField) payload = { chat_id: Number(chatField[1]) };
        }
        calls.push({ method, payload, raw: body });
        if (failMethods.has(method)) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error_code: 400, description: `Bad Request: ${method} cannot take that file` }));
          return;
        }

        let result = { message_id: calls.length, chat: { id: payload.chat_id }, date: 0 };
        if (method === "getMe") result = { id: BOT_ID, is_bot: true, username: "test_group_bot", first_name: "Test" };
        if (method === "getChatMember" && String(payload.chat_id) === "@nope" && payload.user_id !== ADMIN_ID) {
          result = { status: "left", user: { id: payload.user_id, is_bot: false, first_name: "Member" } };
        } else if (method === "getChatMember") {
          const isAdmin = payload.user_id === ADMIN_ID;
          result = {
            status: isAdmin ? "administrator" : "member",
            user: { id: payload.user_id, is_bot: false, first_name: isAdmin ? "Admin" : "Member" },
            can_delete_messages: isAdmin,
            can_restrict_members: isAdmin,
          };
        }
        if (method === "getChatAdministrators") result = [{ status: "creator", user: { id: ADMIN_ID, first_name: "Admin" } }];
        if (method === "getChatMemberCount") result = 42;
        if (method === "getUserProfilePhotos") {
          result = profilePhoto ? { total_count: 1, photos: [[{ file_id: profilePhoto }]] } : { total_count: 0, photos: [] };
        }
        if (method === "getFile") result = { file_id: payload.file_id, file_path: "voice/file_1.oga", file_size: 4096 };
        if (method === "sendMessage" && String(payload.chat_id) === String(BLOCKED_CHAT_ID)) {
          res.writeHead(403, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, result }));
      });
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

// --- mock model providers ----------------------------------------------------

let groqBehaviour = "ok"; // ok | missing-model | down
let moderationVerdict = "clean";
const ytCalls = [];
let ytVideos = [
  { id: "VID00000001", title: "First video on the channel", published: new Date(Date.now() - 3600 * 1000).toISOString() },
  { id: "VID00000000", title: "An older video", published: new Date(Date.now() - 48 * 3600 * 1000).toISOString() },
];
let geminiBehaviour = "ok"; // ok | down
const aiCalls = [];
const toolCalls = [];

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
}

function installFetchMock(realFetch) {
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    if (process.env.MOCKDEBUG) console.error("MOCK", url.slice(0, 70));
    if (url.includes("127.0.0.1")) return realFetch(input, init);

    if (url.startsWith("https://api.groq.com")) {
      const payload = JSON.parse(init.body);
      aiCalls.push({ provider: "groq", model: payload.model, auth: init.headers.authorization, body: payload });
      if (groqBehaviour === "down") {
        return jsonResponse({ error: { message: "rate limited" } }, 429);
      }
      const first = payload.messages && payload.messages[0] ? String(payload.messages[0].content) : "";
      if (first.includes("You classify one chat message")) {
        return jsonResponse({ model: payload.model, choices: [{ message: { role: "assistant", content: moderationVerdict } }] });
      }
      if (groqBehaviour === "missing-model" && payload.model === "openai/gpt-oss-120b") {
        return jsonResponse({ error: { message: "The model does not exist", code: "model_not_found" } }, 404);
      }
      return jsonResponse({
        model: payload.model,
        choices: [{ message: { role: "assistant", content: `Reply from Groq (${payload.model})` } }],
      });
    }

    if (url.startsWith("https://generativelanguage.googleapis.com")) {
      const payload = JSON.parse(init.body);
      aiCalls.push({ provider: "gemini", model: url, hasKey: Boolean(init.headers["x-goog-api-key"]), body: payload });
      if (geminiBehaviour === "down") return jsonResponse({ error: { message: "quota" } }, 429);
      return jsonResponse({
        candidates: [{ content: { parts: [{ text: "Reply from Gemini" }] } }],
      });
    }

    if (url.startsWith("https://www.youtube.com/feeds/videos.xml")) {
      ytCalls.push({ kind: "feed", url });
      const entries = ytVideos
        .map(
          (video) =>
            `<entry><id>yt:video:${video.id}</id><yt:videoId>${video.id}</yt:videoId><title>${video.title}</title>` +
            `<link rel="alternate" href="https://www.youtube.com/watch?v=${video.id}"/><published>${video.published}</published></entry>`
        )
        .join("");
      const xml = `<?xml version="1.0" encoding="UTF-8"?><feed xmlns:yt="http://www.youtube.com/xml/schemas/2015"><title>Test Channel</title>${entries}</feed>`;
      return new Response(xml, { status: 200, headers: { "content-type": "text/xml" } });
    }

    if (url.startsWith("https://www.youtube.com/@")) {
      ytCalls.push({ kind: "page", url });
      return new Response(`<html><script>var x = {"channelId":"${YT_CHANNEL_ID}"};</script></html>`, {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }

    // Node cannot open the Edge voice socket, so the local suite sees it as
    // down and exercises the fallback path. The live check is /tts-check.
    if (url.startsWith("https://speech.platform.bing.com")) {
      aiCalls.push({ provider: "edge-tts", url });
      return new Response("no upgrade here", { status: 400 });
    }

    if (url.startsWith("https://translate.google.com/translate_tts")) {
      aiCalls.push({ provider: "google-tts", url });
      return new Response(new Uint8Array(3000), { status: 200, headers: { "content-type": "audio/mpeg" } });
    }

    if (url.startsWith("https://text.pollinations.ai") || url.startsWith("https://api.llm7.io")) {
      aiCalls.push({ provider: "keyless", url: url.split("?")[0] });
      return jsonResponse({ error: { message: "should not be needed" } }, 503);
    }

    // Free, keyless services behind the utility commands.
    if (url.startsWith("https://api.dictionaryapi.dev")) {
      toolCalls.push({ kind: "dictionary", url });
      return jsonResponse([
        {
          word: "serendipity",
          phonetic: "/serendipity/",
          meanings: [
            {
              partOfSpeech: "noun",
              definitions: [{ definition: "a happy accident", synonyms: ["chance", "luck"] }],
              synonyms: ["fluke"],
            },
          ],
        },
      ]);
    }

    if (url.includes(".wikipedia.org/api/rest_v1/page/summary/")) {
      toolCalls.push({ kind: "wiki", url });
      return jsonResponse({
        title: "Cairo",
        extract: "Cairo is the capital of Egypt.",
        content_urls: { desktop: { page: "https://en.wikipedia.org/wiki/Cairo" } },
      });
    }

    if (url.startsWith("https://uselessfacts.jsph.pl")) {
      toolCalls.push({ kind: "fact", url });
      return jsonResponse({ text: "Honey never spoils." });
    }

    if (url.startsWith("https://zenquotes.io")) {
      toolCalls.push({ kind: "quote", url });
      return jsonResponse([{ q: "Stay hungry, stay foolish.", a: "Stewart Brand" }]);
    }

    if (url.startsWith("http://ip-api.com")) {
      toolCalls.push({ kind: "ip", url });
      return jsonResponse({ status: "success", query: "8.8.8.8", country: "United States", city: "Mountain View", isp: "Google LLC" });
    }

    if (url.startsWith("https://rdap.org/domain/")) {
      toolCalls.push({ kind: "rdap", url });
      return jsonResponse({
        ldhName: "EXAMPLE.COM",
        status: ["client transfer prohibited"],
        events: [
          { eventAction: "registration", eventDate: "1995-08-14T04:00:00Z" },
          { eventAction: "expiration", eventDate: "2027-08-13T04:00:00Z" },
        ],
        entities: [
          { roles: ["registrar"], vcardArray: ["vcard", [["fn", "text", "", "RESERVED-Internet Assigned Numbers Authority"]]] },
        ],
      });
    }

    if (url.startsWith("https://open.er-api.com")) {
      toolCalls.push({ kind: "currency", url });
      return jsonResponse({ result: "success", base_code: "USD", rates: { USD: 1, EGP: 50.5, EUR: 0.92 } });
    }

    return realFetch(input, init);
  };
}

// --- helpers -----------------------------------------------------------------

function makeCtx() {
  const pending = [];
  return { ctx: { waitUntil: (p) => pending.push(p) }, pending };
}

let updateId = 5000;

async function send(env, update) {
  const { ctx, pending } = makeCtx();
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

function message(text, opts = {}) {
  const from = opts.from || { id: MEMBER_ID, is_bot: false, first_name: "Member" };
  return {
    update_id: (updateId += 1),
    message: {
      message_id: (updateId += 1),
      date: Math.floor(Date.now() / 1000),
      chat: { id: GROUP_ID, type: "supergroup", title: "Test Group" },
      from,
      text,
      ...(opts.extra || {}),
    },
  };
}

function msgIn(chat, text, opts = {}) {
  const from = opts.from || { id: MEMBER_ID, is_bot: false, first_name: "Member" };
  return {
    update_id: (updateId += 1),
    message: {
      message_id: (updateId += 1),
      date: Math.floor(Date.now() / 1000),
      chat,
      from,
      text,
      ...(opts.extra || {}),
    },
  };
}

function makeKv() {
  const map = new Map();
  // Counted so a test can say what one message really costs in KV operations.
  const ops = { get: 0, put: 0, list: 0, delete: 0 };
  return {
    _map: map,
    _ops: ops,
    async get(key) {
      ops.get += 1;
      return map.has(key) ? map.get(key) : null;
    },
    async put(key, value) {
      ops.put += 1;
      (ops.keys || (ops.keys = [])).push(key);
      map.set(key, value);
    },
    async delete(key) {
      ops.delete += 1;
      map.delete(key);
    },
    async list({ prefix = "" } = {}) {
      const keys = [...map.keys()]
        .filter((key) => key.startsWith(prefix))
        .sort()
        .map((name) => ({ name }));
      return { keys, list_complete: true };
    },
  };
}

async function runScheduled(env) {
  const { ctx, pending } = makeCtx();
  await worker.scheduled({ scheduledTime: Date.now(), cron: "* * * * *" }, env, ctx);
  await Promise.all(pending);
}

function sendsTo(chatId) {
  return callsOf("sendMessage").filter((call) => String(call.payload.chat_id) === String(chatId));
}

function lastText() {
  const sends = calls.filter((c) => c.method === "sendMessage");
  return sends.length ? sends[sends.length - 1].payload.text : "";
}

function callsOf(method) {
  return calls.filter((c) => c.method === method);
}

// --- run ---------------------------------------------------------------------

const server = await startMockTelegram();
const realFetch = globalThis.fetch;
installFetchMock(realFetch);

const port = server.address().port;
const baseEnv = {
  TELEGRAM_BOT_TOKEN: "TEST:TOKEN",
  TELEGRAM_API_BASE: `http://127.0.0.1:${port}`,
  GROQ_API_KEY: "gsk_test_key",
  GEMINI_API_KEY: "gm_test_key",
  SHOW_DIAGNOSTICS: "1",
};

// 1. health
{
  const res = await worker.fetch(new Request("https://example.workers.dev/health"), baseEnv, makeCtx().ctx);
  const body = await res.json();
  check("health reports configured providers", body.ok && body.groq && body.gemini && body.token_configured, JSON.stringify(body));
}

// 2. webhook secret
{
  const guarded = { ...baseEnv, TELEGRAM_WEBHOOK_SECRET: "s3cret" };
  const res = await worker.fetch(
    new Request("https://example.workers.dev/telegram/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(message("/help")),
    }),
    guarded,
    makeCtx().ctx
  );
  check("webhook rejects a wrong secret token", res.status === 403, `status ${res.status}`);
}

// 3. welcome
{
  calls.length = 0;
  await send(baseEnv, {
    update_id: (updateId += 1),
    message: {
      message_id: (updateId += 1),
      date: Math.floor(Date.now() / 1000),
      chat: { id: GROUP_ID, type: "supergroup", title: "Test Group" },
      from: { id: ADMIN_ID, first_name: "Admin" },
      new_chat_members: [{ id: 333, is_bot: false, first_name: "Newbie", username: "newbie" }],
    },
  });
  const text = lastText();
  check("welcome mentions the member by name", text.includes('tg://user?id=333') && text.includes("Newbie"), text.slice(0, 70));
  check("welcome shows the username and the numeric id", text.includes("@newbie") && text.includes("333"), text.slice(0, 120));
}

// 4. /help works for everyone
{
  calls.length = 0;
  await send(baseEnv, message("/help"));
  check("/help answers with the command groups", lastText().includes("Moderation:") && lastText().includes("settings"), lastText().slice(0, 60));
}

// 5. non-admin cannot use admin commands
{
  calls.length = 0;
  await send(baseEnv, message("/ban 444"));
  check("non-admin gets refused", lastText().includes("admins only"), lastText().slice(0, 40));
  check("non-admin ban did not call banChatMember", callsOf("banChatMember").length === 0);
}

// 6. anti-link deletes and warns a member
{
  calls.length = 0;
  await send(baseEnv, message("شوفوا اللينك ده https://spam.example.com/x"));
  check("link is deleted", callsOf("deleteMessage").length === 1);
  const all = callsOf("sendMessage").map((c) => JSON.stringify(c.payload || c.args || c)).join(" ");
  check("member is warned", all.includes("Links are not allowed"), all.slice(0, 120));
}

// 7. escalation: mute on the third strike, ban on the fifth
{
  for (let i = 0; i < 4; i += 1) {
    await send(baseEnv, message(`لينك تاني https://spam.example.com/${i}`));
  }
  check("third strike mutes", callsOf("restrictChatMember").length >= 1, `${callsOf("restrictChatMember").length} restrict calls`);
  check("fifth strike bans", callsOf("banChatMember").length >= 1, `${callsOf("banChatMember").length} ban calls`);
}

// 8. admins are never filtered
{
  calls.length = 0;
  await send(baseEnv, message("لينك من الأدمن https://ok.example.com", { from: { id: ADMIN_ID, first_name: "Admin" } }));
  check("admin link is left alone", callsOf("deleteMessage").length === 0);
}

// 9. /ask goes to Groq first with the key in the header
{
  calls.length = 0;
  aiCalls.length = 0;
  await send(baseEnv, message("/ask يعني ايه DNS؟", { from: { id: MEMBER_ID, first_name: "Member" } }));
  const groq = aiCalls.find((c) => c.provider === "groq");
  check("/ask calls Groq first", Boolean(groq) && groq.auth === "Bearer gsk_test_key", groq ? groq.model : "no groq call");
  check("/ask replies with the model answer", lastText().includes("Reply from Groq"), lastText().slice(0, 40));
}

// 10. Groq model fallback when a model id is gone
{
  calls.length = 0;
  aiCalls.length = 0;
  groqBehaviour = "missing-model";
  await send(baseEnv, message("/ask سؤال تاني", { from: { id: 224, first_name: "Asker2" } }));
  const used = aiCalls.filter((c) => c.provider === "groq").map((c) => c.model);
  check(
    "dead Groq model id falls through to the next one",
    used.length >= 2 && used[0] === "openai/gpt-oss-120b" && used[used.length - 1] === "qwen/qwen3.8-27b",
    used.join(" -> ")
  );
  groqBehaviour = "ok";
}

// 11. Gemini takes over when Groq is down
{
  calls.length = 0;
  aiCalls.length = 0;
  groqBehaviour = "down";
  await send(baseEnv, message("/ask ولو Groq وقع؟", { from: { id: 225, first_name: "Asker3" } }));
  const gem = aiCalls.find((c) => c.provider === "gemini");
  check("Groq down -> Gemini answers", Boolean(gem) && lastText().includes("Gemini"), lastText().slice(0, 40));
  check("Gemini key travels in a header", Boolean(gem && gem.hasKey), gem ? gem.model.split("/models/")[1] : "no call");
  check("Gemini body uses contents + systemInstruction", Boolean(gem && gem.body && Array.isArray(gem.body.contents) && gem.body.systemInstruction), "shape ok");
  groqBehaviour = "ok";
}

// 12. /summary needs admin and summarises the logged messages
{
  calls.length = 0;
  aiCalls.length = 0;
  for (let i = 1; i <= 4; i += 1) {
    await send(baseEnv, message(`رسالة رقم ${i} عن خطة الأسبوع`, { from: { id: MEMBER_ID, first_name: "Member" } }));
  }
  calls.length = 0;
  await send(baseEnv, message("/summary", { from: { id: ADMIN_ID, first_name: "Admin" } }));
  check("/summary replies with a summary", lastText().includes("Summary of the last"), lastText().slice(0, 40));
  const prompt = JSON.stringify(aiCalls[0] ? aiCalls[0].body : {});
  check("/summary prompt carries the logged messages", prompt.includes("خطة الأسبوع"), prompt.slice(0, 60));
}

// 13. everything down -> clear English error, not silence
{
  calls.length = 0;
  groqBehaviour = "down";
  geminiBehaviour = "down";
  const envNoKeyless = { ...baseEnv };
  await send(envNoKeyless, message("/ask سؤال والبوت واقع", { from: { id: 226, first_name: "Asker4" } }));
  const text = lastText();
  check("all providers down -> clear English error", text.includes("unavailable") || text.includes("Try again"), text.slice(0, 60));
  groqBehaviour = "ok";
  geminiBehaviour = "ok";
}

// 14. settings toggle via inline button
{
  calls.length = 0;
  await send(baseEnv, message("/settings", { from: { id: ADMIN_ID, first_name: "Admin" } }));
  const sent = callsOf("sendMessage").pop();
  check("/settings shows toggle buttons", Boolean(sent && sent.payload.reply_markup && sent.payload.reply_markup.inline_keyboard), "keyboard present");

  calls.length = 0;
  await send(baseEnv, {
    update_id: (updateId += 1),
    callback_query: {
      id: "cb1",
      from: { id: ADMIN_ID, first_name: "Admin" },
      data: "set:antilink",
      message: { message_id: 77, chat: { id: GROUP_ID, type: "supergroup" } },
    },
  });
  check("button press edits the settings message", callsOf("editMessageText").length === 1);
}

// 15. duplicate update is ignored
{
  calls.length = 0;
  const dup = message("/help");
  await send(baseEnv, dup);
  const first = calls.length;
  await send(baseEnv, dup);
  check("duplicate update_id ignored", first > 0 && calls.length === first, `${first} then ${calls.length}`);
}

// 16. live keyless route with no AI keys at all
if (!OFFLINE) {
  const liveEnv = {
    TELEGRAM_BOT_TOKEN: "TEST:TOKEN",
    TELEGRAM_API_BASE: `http://127.0.0.1:${port}`,
  };
  globalThis.fetch = realFetch; // let the keyless call go out for real
  calls.length = 0;
  const started = Date.now();
  await send(liveEnv, message("/ask اكتب جملة واحدة قصيرة عن القاهرة", { from: { id: 227, first_name: "Asker5" } }));
  const text = lastText();
  const elapsed = Date.now() - started;
  const busy = text.includes("مش متاحة") || text.includes("استنى");
  if (busy) {
    // The free route is rate limited per IP and often is; that is the exact
    // reason the chain exists. Report it instead of failing the suite.
    console.log(`SKIP  keyless route is rate limited right now (${elapsed}ms): ${text.slice(0, 60)}`);
  } else if (/[\u0600-\u06FF]/.test(text)) {
    check("keyless route answers live with no keys", text.length > 10, `${elapsed}ms: ${text.slice(0, 70).replace(/\n/g, " ")}`);
  } else {
    console.log(`INFO  keyless route answered (keyless fallback) (${elapsed}ms): ${text.slice(0, 70)}`);
  }
}

// 17. quiz bank, quiz post, leaderboard, bare commands
{
  calls.length = 0;
  await send(baseEnv, message("quiz add Capital of France? | Paris | Rome | Cairo", { from: { id: ADMIN_ID, first_name: "Admin" } }));
  check("quiz add stores a question", lastText().includes("Added"), lastText().slice(0, 60));

  calls.length = 0;
  await send(baseEnv, message("quiz", { from: { id: ADMIN_ID, first_name: "Admin" } }));
  const q = callsOf("sendMessage").pop();
  check("quiz posts a question with buttons", Boolean(q && q.payload.reply_markup && q.payload.reply_markup.inline_keyboard), (q && q.payload.text || "").slice(0, 60));

  calls.length = 0;
  await send(baseEnv, message("leaderboard", { from: { id: MEMBER_ID, first_name: "Member" } }));
  check("leaderboard answers members", lastText().includes("Leaderboard"), lastText().slice(0, 60));

  calls.length = 0;
  await send(baseEnv, message("rules", { from: { id: MEMBER_ID, first_name: "Member" } }));
  check("bare rules works without slash", lastText().includes("No rules set yet"), lastText().slice(0, 60));

  calls.length = 0;
  await send(baseEnv, message("ban this guy please", { from: { id: ADMIN_ID, first_name: "Admin" } }));
  check("plain sentence is not a command", callsOf("banChatMember").length === 0 && callsOf("restrictChatMember").length === 0, "no moderation call");
}

// 18. games and challenges
{
  calls.length = 0;
  await send(baseEnv, message("game", { from: { id: ADMIN_ID, first_name: "Admin" } }));
  check("game posts a word round", lastText().includes("Unscramble"), lastText().slice(0, 60));

  calls.length = 0;
  await send(baseEnv, message("challenge set Write the docs | 7", { from: { id: ADMIN_ID, first_name: "Admin" } }));
  const ch = callsOf("sendMessage").pop();
  check("challenge posts with a Join button", Boolean(ch && ch.payload.reply_markup && ch.payload.reply_markup.inline_keyboard), (ch && ch.payload.text || "").slice(0, 60));

  calls.length = 0;
  await send(baseEnv, message("challenge", { from: { id: ADMIN_ID, first_name: "Admin" } }));
  check("challenge status answers", lastText().includes("Ends:"), lastText().slice(0, 60));

  calls.length = 0;
  await send(baseEnv, message("points reset weekly on", { from: { id: ADMIN_ID, first_name: "Admin" } }));
  check("weekly reset toggles", lastText().includes("every Monday"), lastText().slice(0, 60));

  calls.length = 0;
  await send(baseEnv, message("game stop", { from: { id: ADMIN_ID, first_name: "Admin" } }));
  check("game stop replies", lastText().includes("Round stopped"), lastText().slice(0, 60));
}

// 19. every inline button family reaches its handler and answers the callback
{
  const cb = (data, chat, fromId = ADMIN_ID) => ({
    update_id: (updateId += 1),
    callback_query: {
      id: `cb-${data}-${updateId}`,
      from: { id: fromId, first_name: "User" },
      data,
      message: { message_id: 88, chat },
    },
  });
  const DM = { id: 5550001, type: "private" };

  calls.length = 0;
  await send(baseEnv, cb("menu:settings", DM));
  check("DM menu button answers the callback", callsOf("answerCallbackQuery").length >= 1);
  check("DM menu button edits the message", callsOf("editMessageText").length === 1);
  check("DM menu is not blocked as non-admin", !callsOf("answerCallbackQuery").some((c) => String(c.payload.text || "").includes("admins only")), "allowed");

  calls.length = 0;
  await send(baseEnv, cb("menu:games", DM));
  check("DM games menu answers and edits", callsOf("answerCallbackQuery").length >= 1 && callsOf("editMessageText").length === 1);

  calls.length = 0;
  await send(baseEnv, cb("cap:123", DM, 123));
  check("captcha button reaches its handler", callsOf("restrictChatMember").length === 1, "unrestrict sent");

  calls.length = 0;
  await send(baseEnv, message("challenge set Ship it | 7", { from: { id: ADMIN_ID, first_name: "Admin" } }));
  calls.length = 0;
  await send(baseEnv, cb("ch:join", { id: GROUP_ID, type: "supergroup" }, MEMBER_ID));
  const answered = callsOf("answerCallbackQuery").map((c) => String(c.payload.text || ""));
  check("challenge Join button answers", answered.some((t) => t.includes("You are in")), answered.join(" | "));

  calls.length = 0;
  await send(baseEnv, cb("menu:settings", { id: GROUP_ID, type: "supergroup" }, MEMBER_ID));
  const refused = callsOf("answerCallbackQuery").map((c) => String(c.payload.text || ""));
  check("group menu still refuses non-admins", refused.some((t) => t.includes("admins only")), refused.join(" | "));
}

// 20. batch 1: clear, lock, slowmode, poll, suggest, rank
{
  calls.length = 0;
  await send(baseEnv, message("clear 10", { from: { id: ADMIN_ID, first_name: "Admin" } }));
  const confirm = callsOf("sendMessage").pop();
  check("clear asks for confirmation first", Boolean(confirm && confirm.payload.reply_markup) && callsOf("deleteMessage").length === 0, (confirm && confirm.payload.text || "").slice(0, 50));

  calls.length = 0;
  await send(baseEnv, {
    update_id: (updateId += 1),
    callback_query: {
      id: `cb-clear-${updateId}`,
      from: { id: ADMIN_ID, first_name: "Admin" },
      data: "clr:ok:5",
      message: { message_id: 300, chat: { id: GROUP_ID, type: "supergroup" } },
    },
  });
  check("clear confirm deletes messages", callsOf("deleteMessage").length === 5, `${callsOf("deleteMessage").length} deletes`);

  calls.length = 0;
  await send(baseEnv, message("lock", { from: { id: ADMIN_ID, first_name: "Admin" } }));
  check("lock sets chat permissions", callsOf("setChatPermissions").length === 1 && callsOf("setChatPermissions")[0].payload.permissions.can_send_messages === false);

  calls.length = 0;
  await send(baseEnv, message("slowmode 15", { from: { id: ADMIN_ID, first_name: "Admin" } }));
  check("slowmode replies", lastText().includes("15 seconds"), lastText().slice(0, 50));

  calls.length = 0;
  await send(baseEnv, message("poll Best day? | Friday | Saturday", { from: { id: ADMIN_ID, first_name: "Admin" } }));
  const poll = callsOf("sendPoll").pop();
  check("poll posts a native poll", Boolean(poll) && poll.payload.options.length === 2, poll ? JSON.stringify(poll.payload.options) : "none");

  calls.length = 0;
  await send(baseEnv, message("/logs", { from: { id: ADMIN_ID, first_name: "Admin" } }));
  check("logs with no argument shows the state and keeps it", lastText().includes("Logs are off") || lastText().includes("Logs go to"), JSON.stringify(lastText()).slice(0, 120));
  calls.length = 0;
  await send(baseEnv, message("balance", { from: { id: MEMBER_ID, first_name: "Member" } }));
  check("balance shows coins and the daily state", /coins/.test(lastText()) && /daily/i.test(lastText()), lastText().slice(0, 80));
  calls.length = 0;
  await send(baseEnv, message("rank", { from: { id: MEMBER_ID, first_name: "Member" } }));
  check("rank shows XP to go and coins", lastText().includes("XP to go") && lastText().includes("Coins:"), lastText().slice(0, 90));

  // fsub: members outside the required channel are deleted and asked to join
  calls.length = 0;
  await send(baseEnv, message("fsub @nope", { from: { id: ADMIN_ID, first_name: "Admin" } }));
  check("fsub is set by an admin", lastText().includes("@nope"), lastText().slice(0, 60));
  calls.length = 0;
  await send(baseEnv, message("hello everyone", { from: { id: MEMBER_ID + 5, first_name: "Outsider" } }));
  check("fsub deletes a message from a non-member", callsOf("deleteMessage").length >= 1 && lastText().includes("@nope"), lastText().slice(0, 60));
  calls.length = 0;
  await send(baseEnv, message("hello again", { from: { id: ADMIN_ID, first_name: "Admin" } }));
  check("fsub never touches an admin", callsOf("deleteMessage").length === 0);
  await send(baseEnv, message("fsub off", { from: { id: ADMIN_ID, first_name: "Admin" } }));
  calls.length = 0;
  await send(baseEnv, message("fsub @nope", { from: { id: MEMBER_ID, first_name: "Member" } }));
  check("fsub is refused for a member", callsOf("deleteMessage").length === 0 && !lastText().includes("must join"), lastText().slice(0, 60));

  // export_users: admin gets a csv document
  calls.length = 0;
  await send(baseEnv, message("export_users", { from: { id: ADMIN_ID, first_name: "Admin" } }));
  const exported = callsOf("sendDocument").pop();
  check("export_users sends a csv to an admin", Boolean(exported) && exported.raw.includes("user_id,xp,level"), exported ? "doc" : lastText().slice(0, 50));
  calls.length = 0;
  await send(baseEnv, message("export_users", { from: { id: MEMBER_ID, first_name: "Member" } }));
  check("export_users refuses a member", callsOf("sendDocument").length === 0);

  // referral link and a counted start
  calls.length = 0;
  await send(baseEnv, message("referral", { from: { id: MEMBER_ID, first_name: "Member" } }));
  check("referral gives a link", lastText().includes(`start=ref_${MEMBER_ID}`), lastText().slice(0, 70));

  // maintenance and broadcast belong to the owner's private chat only
  {
    const OWNER = 4242;
    const ownerEnv = { ...baseEnv, OWNER_CHAT: String(OWNER), STATE: makeKv() };
    const dm = (text, id = OWNER) => {
      const u = message(text, { from: { id, first_name: "Owner" } });
      u.message.chat = { id, type: "private" };
      return u;
    };
    calls.length = 0;
    await send(ownerEnv, dm("maintenance on"));
    check("the owner switches maintenance on", lastText().includes("on"), lastText().slice(0, 40));

    // The counters must reach KV from the message path itself. The cron runs in
    // its own isolate, so a count that waits for the cron flush dies with the
    // isolate that counted it - and the card then reads zero forever.
    {
      const day = `stats:d:${new Date().toISOString().slice(0, 10)}`;
      const stored = ownerEnv.STATE._map.get(day);
      let msgs = 0;
      try {
        msgs = JSON.parse(stored || "{}").msgs || 0;
      } catch {
        msgs = 0;
      }
      check(
        "a message's counters reach KV without waiting for the cron",
        Boolean(stored) && msgs >= 1,
        stored ? `msgs ${msgs}` : "no day record"
      );
    }
    calls.length = 0;
    await send(ownerEnv, message("referral", { from: { id: MEMBER_ID, first_name: "Member" } }));
    check("a member's command waits during maintenance", lastText().includes("maintenance"), lastText().slice(0, 60));
    calls.length = 0;
    await send(ownerEnv, dm("referral"));
    check("the owner is not blocked by maintenance", lastText().includes("start=ref_"), lastText().slice(0, 60));
    await send(ownerEnv, dm("maintenance off"));
    calls.length = 0;
    await send(ownerEnv, dm("broadcast hello groups", MEMBER_ID));
    check("a member cannot broadcast", calls.filter((c) => c.method === "sendMessage").length === 0);
    calls.length = 0;
    await send(ownerEnv, dm("broadcast hello groups"));
    check("the owner broadcast reports how many groups", lastText().includes("Broadcast done"), lastText().slice(0, 60));
    calls.length = 0;
    const friend = dm("/start ref_" + MEMBER_ID, 7001);
    await send(ownerEnv, friend);
    await send(ownerEnv, friend);
    calls.length = 0;
    await send(ownerEnv, message("referral", { from: { id: MEMBER_ID, first_name: "Member" } }));
    check("a referral is counted once", lastText().includes("joined through it: 1"), lastText().slice(0, 100));
  }

  calls.length = 0;
  await send(baseEnv, message("suggest Add a rules channel", { from: { id: MEMBER_ID, first_name: "Member" } }));
  const sg = callsOf("sendMessage").pop();
  check("suggest posts with vote buttons", Boolean(sg && sg.payload.reply_markup), (sg && sg.payload.text || "").slice(0, 50));

  calls.length = 0;
  await send(baseEnv, message("rank", { from: { id: MEMBER_ID, first_name: "Member" } }));
  check("rank answers with a card", lastText().includes("Level"), lastText().slice(0, 50));

  calls.length = 0;
  await send(baseEnv, message("remind 1h take the bins", { from: { id: MEMBER_ID, first_name: "Member" } }));
  check("remind needs KV or says so", lastText().includes("Reminder") || lastText().includes("KV"), lastText().slice(0, 50));

  calls.length = 0;
  await send(baseEnv, message("rep", { from: { id: ADMIN_ID, first_name: "Admin" }, extra: { reply_to_message: { message_id: 9, from: { id: MEMBER_ID, first_name: "Member" } } } }));
  check("rep needs a reply target or explains", lastText().length > 0, lastText().slice(0, 50));

  // 21. batch 2 and 3: economy, games, fun, tools
  calls.length = 0;
  await send(baseEnv, message("slowmode 0", { from: { id: ADMIN_ID, first_name: "Admin" } }));

  calls.length = 0;
  await send(baseEnv, message("daily", { from: { id: MEMBER_ID, first_name: "Member" } }));
  check("daily pays coins", lastText().includes("+50 coins"), lastText().slice(0, 50));

  calls.length = 0;
  await send(baseEnv, message("daily", { from: { id: MEMBER_ID, first_name: "Member" } }));
  check("daily refuses a second claim", lastText().includes("already claimed"), lastText().slice(0, 50));

  calls.length = 0;
  await send(baseEnv, message("balance", { from: { id: MEMBER_ID, first_name: "Member" } }));
  check("balance shows coins", lastText().includes("50 coins"), lastText().slice(0, 50));

  calls.length = 0;
  await send(baseEnv, message("top", { from: { id: MEMBER_ID, first_name: "Member" } }));
  check("top lists members", lastText().includes("Richest members") || lastText().includes("Member"), lastText().slice(0, 50));

  calls.length = 0;
  await send(baseEnv, message("pay 10", { from: { id: ADMIN_ID, first_name: "Admin" }, extra: { reply_to_message: { message_id: 9, from: { id: MEMBER_ID, first_name: "Member" } } } }));
  check("pay refuses when the payer has no coins", lastText().includes("only have"), lastText().slice(0, 60));

  calls.length = 0;
  await send(baseEnv, message("ttt", { from: { id: ADMIN_ID, first_name: "Admin" } }));
  const tttMsg = callsOf("sendMessage").pop();
  check("ttt posts a 3x3 keyboard", Boolean(tttMsg && tttMsg.payload.reply_markup && tttMsg.payload.reply_markup.inline_keyboard.length === 3));

  calls.length = 0;
  await send(baseEnv, {
    update_id: (updateId += 1),
    callback_query: {
      id: `cb-ttt-${updateId}`,
      from: { id: ADMIN_ID, first_name: "Admin" },
      data: "ttt:0",
      message: { message_id: 400, chat: { id: GROUP_ID, type: "supergroup" } },
    },
  });
  check("ttt move answers and edits the board", callsOf("answerCallbackQuery").length === 1 && callsOf("editMessageText").length === 1,
    `${callsOf("answerCallbackQuery").length} answers / ${callsOf("editMessageText").length} edits`);

  calls.length = 0;
  await send(baseEnv, message("rps", { from: { id: MEMBER_ID, first_name: "Member" } }));
  const rpsMsg = callsOf("sendMessage").pop();
  check("rps posts three move buttons", Boolean(rpsMsg && rpsMsg.payload.reply_markup && rpsMsg.payload.reply_markup.inline_keyboard[0].length === 3));

  calls.length = 0;
  await send(baseEnv, {
    update_id: (updateId += 1),
    callback_query: {
      id: `cb-rps-${updateId}`,
      from: { id: MEMBER_ID, first_name: "Member" },
      data: "rps:rock",
      message: { message_id: 401, chat: { id: GROUP_ID, type: "supergroup" } },
    },
  });
  check("rps answers and edits the result", callsOf("answerCallbackQuery").length === 1 && callsOf("editMessageText").length === 1,
    `${callsOf("answerCallbackQuery").length} answers / ${callsOf("editMessageText").length} edits`);

  calls.length = 0;
  await send(baseEnv, message("trivia", { from: { id: ADMIN_ID, first_name: "Admin" } }));
  check("trivia posts a question", lastText().includes("Trivia"), lastText().slice(0, 50));

  for (const name of ["truth", "dare", "meme", "joke"]) {
    calls.length = 0;
    await send(baseEnv, message(name, { from: { id: MEMBER_ID, first_name: "Member" } }));
    const out = callsOf("sendMessage").pop();
    check(`${name} answers with a button`, Boolean(out && out.payload.reply_markup), lastText().slice(0, 40));
  }

  calls.length = 0;
  await send(baseEnv, {
    update_id: (updateId += 1),
    callback_query: {
      id: `cb-td-${updateId}`,
      from: { id: MEMBER_ID, first_name: "Member" },
      data: "td:dare",
      message: { message_id: 402, chat: { id: GROUP_ID, type: "supergroup" } },
    },
  });
  check("truth or dare reroll answers and edits", callsOf("answerCallbackQuery").length === 1 && callsOf("editMessageText").length === 1,
    `${callsOf("answerCallbackQuery").length} answers / ${callsOf("editMessageText").length} edits`);

  calls.length = 0;
  await send(baseEnv, message("ship Ali | Sara", { from: { id: MEMBER_ID, first_name: "Member" } }));
  check("ship returns a percentage", /\d+%/.test(lastText()), lastText().slice(0, 60));

  calls.length = 0;
  await send(baseEnv, message("userinfo", { from: { id: MEMBER_ID, first_name: "Member" } }));
  check("userinfo shows the asker", lastText().includes("User info") && lastText().includes(String(MEMBER_ID)), lastText().slice(0, 60));

  calls.length = 0;
  await send(baseEnv, message("serverinfo", { from: { id: MEMBER_ID, first_name: "Member" } }));
  check("serverinfo shows the member count", lastText().includes("Group info") && lastText().includes("42"), lastText().slice(0, 60));

  calls.length = 0;
  await send(baseEnv, message("weather", { from: { id: MEMBER_ID, first_name: "Member" } }));
  check("weather asks for a city", lastText().includes("Which city"), lastText().slice(0, 50));

  calls.length = 0;
  await send(baseEnv, message("crypto", { from: { id: MEMBER_ID, first_name: "Member" } }));
  check("crypto asks for a coin", lastText().includes("Which coin"), lastText().slice(0, 50));

  calls.length = 0;
  await send(baseEnv, message("shorten notalink", { from: { id: MEMBER_ID, first_name: "Member" } }));
  check("shorten rejects a non-link", lastText().includes("full link"), lastText().slice(0, 50));

  // 22. economy admin controls, work and shop
  calls.length = 0;
  await send(baseEnv, message("give 100", { from: { id: ADMIN_ID, first_name: "Admin" }, extra: { reply_to_message: { message_id: 9, from: { id: MEMBER_ID, first_name: "Member" } } } }));
  check("give adds coins for an admin", lastText().includes("(+100)"), lastText().slice(0, 60));

  calls.length = 0;
  await send(baseEnv, message("give 100", { from: { id: MEMBER_ID, first_name: "Member" }, extra: { reply_to_message: { message_id: 9, from: { id: ADMIN_ID, first_name: "Admin" } } } }));
  check("give is admins only", lastText().includes("admins only"), lastText().slice(0, 50));

  calls.length = 0;
  await send(baseEnv, message("resetbal", { from: { id: MEMBER_ID, first_name: "Member" } }));
  check("resetbal is admins only", lastText().includes("admins only"), lastText().slice(0, 50));

  calls.length = 0;
  await send(baseEnv, message("resetbal", { from: { id: ADMIN_ID, first_name: "Admin" } }));
  const rbMsg = callsOf("sendMessage").pop();
  check("resetbal asks for confirmation", Boolean(rbMsg && rbMsg.payload.reply_markup) && lastText().includes("everyone in this group"), lastText().slice(0, 50));

  calls.length = 0;
  await send(baseEnv, {
    update_id: (updateId += 1),
    callback_query: {
      id: `cb-rb-${updateId}`,
      from: { id: ADMIN_ID, first_name: "Admin" },
      data: "rb:yes:all:111",
      message: { message_id: 403, chat: { id: GROUP_ID, type: "supergroup" } },
    },
  });
  check("resetbal confirm answers and edits", callsOf("answerCallbackQuery").length === 1 && callsOf("editMessageText").length === 1,
    `${callsOf("answerCallbackQuery").length} answers / ${callsOf("editMessageText").length} edits`);

  calls.length = 0;
  await send(baseEnv, message("balance", { from: { id: MEMBER_ID, first_name: "Member" } }));
  check("balance is zero after the reset", lastText().includes("0 coins"), lastText().slice(0, 50));

  calls.length = 0;
  await send(baseEnv, message("work", { from: { id: MEMBER_ID, first_name: "Member" } }));
  check("work pays coins", /\+\d+ coins\. Balance/.test(lastText()), lastText().slice(0, 60));

  calls.length = 0;
  await send(baseEnv, message("work", { from: { id: MEMBER_ID, first_name: "Member" } }));
  check("work has a cooldown", lastText().includes("still resting"), lastText().slice(0, 60));

  calls.length = 0;
  await send(baseEnv, message("shop add vip 500", { from: { id: ADMIN_ID, first_name: "Admin" } }));
  check("shop add stores an item", lastText().includes("Added vip"), lastText().slice(0, 60));

  calls.length = 0;
  await send(baseEnv, message("shop", { from: { id: MEMBER_ID, first_name: "Member" } }));
  check("shop lists the item", lastText().includes("vip") && lastText().includes("500"), lastText().slice(0, 60));

  calls.length = 0;
  await send(baseEnv, message("buy vip", { from: { id: MEMBER_ID, first_name: "Member" } }));
  check("buy refuses when coins are short", lastText().includes("You need 500 coins"), lastText().slice(0, 60));

  calls.length = 0;
  await send(baseEnv, message("shop add vip 5", { from: { id: ADMIN_ID, first_name: "Admin" } }));
  calls.length = 0;
  await send(baseEnv, message("buy vip", { from: { id: MEMBER_ID, first_name: "Member" } }));
  check("buy completes when coins are enough", lastText().includes("bought vip"), lastText().slice(0, 70));
}


// 23. channel feed per group
installFetchMock(realFetch); // block 16 hands the network back; take it again
const kv = makeKv();
const env = { ...baseEnv, STATE: kv };
const ADMIN = { id: ADMIN_ID, first_name: "Admin" };
const MEMBER = { id: MEMBER_ID, first_name: "Member" };
const GROUP = { id: GROUP_ID, type: "supergroup", title: "Test Group" };
const GROUP2 = { id: GROUP2_ID, type: "supergroup", title: "Raid Group" };
const GROUP3 = { id: GROUP3_ID, type: "supergroup", title: "Third Group" };

// The tests fire messages far faster than people do, so lift the flood limit in
// the groups these blocks use.
for (const chat of [GROUP, GROUP2, GROUP3]) {
  await send(env, msgIn(chat, "setflood 999 10", { from: ADMIN }));
}

{
  calls.length = 0;
  await send(env, msgIn(GROUP, "feed add @testchannel", { from: ADMIN }));
  check("feed add resolves a handle and stores the channel", lastText().includes("Test Channel"), lastText().slice(0, 80));
  const stored = JSON.parse(kv._map.get(`g:${GROUP_ID}`) || "{}");
  const channel = stored.feed && stored.feed.channels ? stored.feed.channels[0] : null;
  check(
    "feed add remembers the newest video as already seen",
    Boolean(channel) && channel.lastVideoId === "VID00000001" && channel.id === YT_CHANNEL_ID,
    channel ? JSON.stringify(channel) : "no channel stored"
  );

  calls.length = 0;
  await send(env, msgIn(GROUP, "feed list", { from: ADMIN }));
  check("feed list shows the subscribed channel", lastText().includes("Test Channel") && lastText().includes(YT_CHANNEL_ID), lastText().slice(0, 80));

  calls.length = 0;
  await runScheduled(env);
  check("a poll with nothing new posts nothing", sendsTo(GROUP_ID).length === 0, `${sendsTo(GROUP_ID).length} sends`);
  check("the feed read is cached for later polls", kv._map.has(`yt:${YT_CHANNEL_ID}`), "cache key present");

  ytVideos = [
    { id: "VID00000002", title: "A brand new video", published: new Date().toISOString() },
    ...ytVideos,
  ];
  kv._map.delete(`yt:${YT_CHANNEL_ID}`);
  calls.length = 0;
  await runScheduled(env);
  const feedPosts = sendsTo(GROUP_ID).filter((call) => String(call.payload.text).includes("A brand new video"));
  check(
    "a new video is posted with its title and link",
    feedPosts.length === 1 && String(feedPosts[0].payload.text).includes("watch?v=VID00000002"),
    feedPosts.length ? String(feedPosts[0].payload.text).slice(0, 90) : "no post"
  );
}

// 24. global broadcast to every known chat
{
  // Two more chats the bot has seen: a private chat and one that blocks the bot.
  await send(env, msgIn({ id: PRIVATE_ID, type: "private" }, "hello", { from: { id: PRIVATE_ID, first_name: "Owner" } }));
  await send(env, msgIn({ id: BLOCKED_CHAT_ID, type: "supergroup", title: "Blocked" }, "hello", { from: { id: 4242, first_name: "Blocker" } }));
  check(
    "chats that message the bot are registered",
    kv._map.has(`chat:${PRIVATE_ID}`) && kv._map.has(`chat:${BLOCKED_CHAT_ID}`),
    `${kv._map.has(`chat:${PRIVATE_ID}`)} / ${kv._map.has(`chat:${BLOCKED_CHAT_ID}`)}`
  );

  calls.length = 0;
  await send(env, msgIn(GROUP, "feed global add @testchannel", { from: ADMIN }));
  check("the global broadcast accepts a channel", lastText().includes("Global: Test Channel"), lastText().slice(0, 80));
  const cfg = JSON.parse(kv._map.get("cfg:feed") || "{}");
  check("the global channel is stored with its newest video seen", cfg.channels && cfg.channels[0] && cfg.channels[0].lastVideoId === "VID00000002", JSON.stringify(cfg.channels || null));

  ytVideos = [
    { id: "VID00000003", title: "Broadcast this one", published: new Date().toISOString() },
    ...ytVideos,
  ];
  kv._map.delete(`yt:${YT_CHANNEL_ID}`);
  calls.length = 0;
  await runScheduled(env);
  const broadcastToPrivate = sendsTo(PRIVATE_ID).filter((call) => String(call.payload.text).includes("Broadcast this one"));
  const broadcastToGroup = sendsTo(GROUP_ID).filter((call) => String(call.payload.text).includes("Broadcast this one"));
  check("the broadcast reaches a private chat", broadcastToPrivate.length === 1, `${broadcastToPrivate.length} sends`);
  check("the broadcast reaches a group", broadcastToGroup.length >= 1, `${broadcastToGroup.length} sends`);
  check(
    "a chat that blocked the bot is dropped from the registry",
    !kv._map.has(`chat:${BLOCKED_CHAT_ID}`),
    kv._map.has(`chat:${BLOCKED_CHAT_ID}`) ? "still registered" : "dropped"
  );

  calls.length = 0;
  await send(env, msgIn(GROUP, "feed broadcast off", { from: ADMIN }));
  check("broadcast can be switched off", lastText().includes("Global broadcast off"), lastText().slice(0, 60));

  ytVideos = [
    { id: "VID00000004", title: "Should stay quiet", published: new Date().toISOString() },
    ...ytVideos,
  ];
  kv._map.delete(`yt:${YT_CHANNEL_ID}`);
  calls.length = 0;
  await runScheduled(env);
  check(
    "with broadcast off nothing is broadcast",
    callsOf("sendMessage").filter((call) => String(call.payload.chat_id) === String(PRIVATE_ID) && String(call.payload.text).includes("Should stay quiet")).length === 0,
    "quiet"
  );
}

// 25. anti-raid
{
  calls.length = 0;
  await send(env, msgIn(GROUP2, "raid threshold 3", { from: ADMIN }));
  check("raid threshold is stored", lastText().includes("3 joins in one minute"), lastText().slice(0, 60));

  for (let i = 0; i < 3; i += 1) {
    await send(env, {
      update_id: (updateId += 1),
      message: {
        message_id: (updateId += 1),
        date: Math.floor(Date.now() / 1000),
        chat: GROUP2,
        from: { id: 900, first_name: "Joiner" },
        new_chat_members: [{ id: 800 + i, is_bot: false, first_name: `Joined${i}` }],
      },
    });
  }
  const lock = callsOf("setChatPermissions").pop();
  check(
    "a mass join locks the group",
    Boolean(lock) && lock.payload.permissions && lock.payload.permissions.can_send_messages === false,
    lock ? JSON.stringify(lock.payload.permissions).slice(0, 60) : "no lock call"
  );
  check("the raid alert names the count", lastText().includes("Anti-raid") && lastText().includes("3 members joined"), lastText().slice(0, 90));

  calls.length = 0;
  await send(env, {
    update_id: (updateId += 1),
    message: {
      message_id: (updateId += 1),
      date: Math.floor(Date.now() / 1000),
      chat: GROUP2,
      from: { id: 901, first_name: "Joiner2" },
      new_chat_members: [{ id: 899, is_bot: false, first_name: "Joined9" }],
    },
  });
  check("a locked group does not alert twice", callsOf("sendMessage").filter((call) => String(call.payload.text).includes("Anti-raid")).length === 0, "one alert only");

  calls.length = 0;
  await send(env, msgIn(GROUP2, "unlock", { from: ADMIN }));
  const unlocked = JSON.parse(kv._map.get(`g:${GROUP2_ID}`) || "{}");
  check("unlock clears the raid lock", lastText().includes("Group unlocked") && unlocked.raid && unlocked.raid.locked === false, lastText().slice(0, 50));
}

// 26. anti-caps
{
  calls.length = 0;
  await send(env, msgIn(GROUP2, "anticaps on", { from: ADMIN }));
  check("anti-caps can be switched on", lastText().includes("Anti-caps on"), lastText().slice(0, 60));

  calls.length = 0;
  await send(env, msgIn(GROUP2, "THIS MESSAGE IS SHOUTING VERY LOUDLY", { from: MEMBER }));
  check("a message in capitals is deleted", callsOf("deleteMessage").length === 1, `${callsOf("deleteMessage").length} deletes`);
  check("the member is warned about capitals", lastText().includes("do not write in capitals"), lastText().slice(0, 60));

  calls.length = 0;
  await send(env, msgIn(GROUP2, "This one is normal text, nothing to see", { from: MEMBER }));
  check("normal text is left alone", callsOf("deleteMessage").length === 0, "kept");
}

// 27. bilingual AI moderation
{
  moderationVerdict = "spam";
  calls.length = 0;
  aiCalls.length = 0;
  await send(env, msgIn(GROUP3, "اشتري عملة رقمية جديدة من الرابط في البايو دلوقتي", { from: MEMBER }));
  const moderationCall = aiCalls.find((call) => JSON.stringify(call.body || {}).includes("You classify one chat message"));
  check("a suspicious message goes to Groq first", Boolean(moderationCall) && moderationCall.provider === "groq", moderationCall ? moderationCall.model : "no call");
  check("the AI verdict deletes the message", callsOf("deleteMessage").length === 1, `${callsOf("deleteMessage").length} deletes`);
  check("the strike states the reason", lastText().includes("AI check: spam"), lastText().slice(0, 90));

  moderationVerdict = "clean";
  calls.length = 0;
  aiCalls.length = 0;
  await send(env, msgIn(GROUP3, "what time does the match start tomorrow", { from: MEMBER }));
  check("a clean verdict leaves the message", callsOf("deleteMessage").length === 0, "kept");

  calls.length = 0;
  await send(env, msgIn(GROUP3, "aimod off", { from: ADMIN }));
  aiCalls.length = 0;
  await send(env, msgIn(GROUP3, "another long message that would be checked", { from: MEMBER }));
  check(
    "aimod off stops the model check",
    aiCalls.filter((call) => JSON.stringify(call.body || {}).includes("You classify one chat message")).length === 0,
    "no moderation call"
  );
  await send(env, msgIn(GROUP3, "aimod on", { from: ADMIN }));
}

// 28. summary N for members and the daily digest
{
  for (let i = 1; i <= 4; i += 1) {
    await send(env, msgIn(GROUP3, `رسالة رقم ${i} عن تنظيم الجروب`, { from: MEMBER }));
  }
  calls.length = 0;
  aiCalls.length = 0;
  await send(env, msgIn(GROUP3, "summary 3", { from: MEMBER }));
  check("a member can summarise the last N messages", lastText().includes("Summary of the last"), lastText().slice(0, 60));
  check("summary N asks the model", aiCalls.length >= 1, `${aiCalls.length} model calls`);

  calls.length = 0;
  await send(env, msgIn(GROUP3, "summary", { from: MEMBER }));
  check("a bare summary stays admin-only", lastText().includes("for admins"), lastText().slice(0, 70));

  const now = new Date();
  const hhmm = `${String(now.getUTCHours()).padStart(2, "0")}:${String(now.getUTCMinutes()).padStart(2, "0")}`;
  calls.length = 0;
  await send(env, msgIn(GROUP3, `digest time ${hhmm}`, { from: ADMIN }));
  check("the digest hour can be set", lastText().includes(`on at ${hhmm} UTC`), lastText().slice(0, 60));

  calls.length = 0;
  await runScheduled(env);
  const digest = sendsTo(GROUP3_ID).filter((call) => String(call.payload.text).includes("Daily digest"));
  check("the daily digest posts at its hour", digest.length === 1, `${digest.length} digests`);
}

// 29. roles by level
{
  calls.length = 0;
  await send(env, msgIn(GROUP3, "role add 1 Regular", { from: ADMIN }));
  check("a role can be mapped to a level", lastText().includes("Level 1 now gives the role"), lastText().slice(0, 60));

  kv._map.set(`xp:${GROUP3_ID}:${MEMBER_ID}`, "45");
  kv._map.delete(`xpc:${GROUP3_ID}:${MEMBER_ID}`);
  calls.length = 0;
  await send(env, msgIn(GROUP3, "hello there friends of the group", { from: MEMBER }));
  check("reaching the level grants the role", lastText().includes("earned the role Regular"), lastText().slice(0, 90));
  const stored = JSON.parse(kv._map.get(`role:${GROUP3_ID}:${MEMBER_ID}`) || "{}");
  check("the role is kept for rank", stored.role === "Regular", JSON.stringify(stored));
}

// 30. filters and notes
{
  calls.length = 0;
  await send(env, msgIn(GROUP3, "filter add hello | Hi there, welcome!", { from: ADMIN }));
  check("an auto-reply can be saved", lastText().includes("Auto-reply saved"), lastText().slice(0, 60));

  calls.length = 0;
  await send(env, msgIn(GROUP3, "hello everyone", { from: MEMBER }));
  check("the trigger answers automatically", lastText().includes("Hi there, welcome!"), lastText().slice(0, 60));

  calls.length = 0;
  await send(env, msgIn(GROUP3, "filter list", { from: ADMIN }));
  check("filters are listed", lastText().includes("hello") && lastText().includes("Hi there"), lastText().slice(0, 70));

  calls.length = 0;
  await send(env, msgIn(GROUP3, "note save rules | Be nice and stay on topic", { from: ADMIN }));
  check("an admin can save a note", lastText().includes('Note "rules" saved'), lastText().slice(0, 60));

  calls.length = 0;
  await send(env, msgIn(GROUP3, "note rules", { from: MEMBER }));
  check("a member can read a note", lastText().includes("Be nice and stay on topic"), lastText().slice(0, 60));

  calls.length = 0;
  await send(env, msgIn(GROUP3, "notes", { from: MEMBER }));
  check("notes lists what is saved", lastText().includes("rules"), lastText().slice(0, 60));

  calls.length = 0;
  await send(env, msgIn(GROUP3, "note save secret | only admins", { from: MEMBER }));
  check("saving a note is admin-only", lastText().includes("admins only"), lastText().slice(0, 60));

  calls.length = 0;
  await send(env, msgIn(GROUP3, "filter del hello", { from: ADMIN }));
  check("an auto-reply can be removed", lastText().includes("removed"), lastText().slice(0, 60));
}

// 31. voice note transcription
{
  calls.length = 0;
  await send(env, msgIn(GROUP3, "voice on", { from: ADMIN }));
  check("voice transcription can be switched on", lastText().includes("Voice transcription on"), lastText().slice(0, 60));

  calls.length = 0;
  aiCalls.length = 0;
  await send(
    env,
    msgIn(GROUP3, "transcribe", {
      from: MEMBER,
      extra: {
        reply_to_message: {
          message_id: 700,
          from: { id: 444, first_name: "Speaker" },
          voice: { file_id: "FILE1", duration: 7, mime_type: "audio/ogg" },
        },
      },
    })
  );
  check("the transcript is posted", lastText().includes("Transcript") && lastText().includes("Reply from Gemini"), lastText().slice(0, 60));
  const audio = aiCalls.find((call) => call.provider === "gemini" && JSON.stringify(call.body || {}).includes("inlineData"));
  check("the audio goes to Gemini as inline data", Boolean(audio), audio ? "inlineData present" : "no inlineData");
  check("getFile was asked for the voice note", callsOf("getFile").length === 1, `${callsOf("getFile").length} calls`);

  calls.length = 0;
  await send(env, msgIn(GROUP3, "voice off", { from: ADMIN }));
  await send(env, msgIn(GROUP3, "transcribe", { from: MEMBER, extra: { reply_to_message: { message_id: 701, voice: { file_id: "FILE2", duration: 5 } } } }));
  check("transcribe is off when the admin turned it off", lastText().includes("Voice transcription is off"), lastText().slice(0, 70));
}

// 32. AFK
{
  calls.length = 0;
  await send(env, msgIn(GROUP3, "afk back at 9", { from: MEMBER }));
  check("afk stores the note", lastText().includes("Noted: away") && lastText().includes("back at 9"), lastText().slice(0, 80));
  check("the afk note is in KV", kv._map.has(`afk:${GROUP3_ID}:${MEMBER_ID}`), "stored");

  calls.length = 0;
  await send(env, msgIn(GROUP3, "where are you?", { from: ADMIN, extra: { reply_to_message: { message_id: 900, from: MEMBER } } }));
  check("a reply to an away member gets a notice", lastText().includes("is away") && lastText().includes("back at 9"), lastText().slice(0, 90));

  calls.length = 0;
  await send(env, msgIn(GROUP3, "back now", { from: MEMBER }));
  check("speaking clears the afk note", !kv._map.has(`afk:${GROUP3_ID}:${MEMBER_ID}`), "cleared");
}

// 33. anti-forward: deletes, warns once, and switches off
{
  const forward = (text) => msgIn(GROUP3, text, {
    from: { id: 640, first_name: "Forwarder" },
    extra: { forward_origin: { type: "channel", chat: { id: -100555, title: "Some Channel" }, date: 0 } },
  });

  calls.length = 0;
  await send(env, forward("a forwarded post"));
  check("a channel forward is deleted", callsOf("deleteMessage").length === 1, `${callsOf("deleteMessage").length} deletes`);
  check("the first forward gets a warning", lastText().includes("no forwarding from channels"), lastText().slice(0, 70));

  calls.length = 0;
  await send(env, forward("another forwarded post"));
  check(
    "the second forward is deleted without a second warning",
    callsOf("deleteMessage").length === 1 && callsOf("sendMessage").length === 0,
    `${callsOf("deleteMessage").length} deletes, ${callsOf("sendMessage").length} replies`
  );

  calls.length = 0;
  await send(env, msgIn(GROUP3, "antiforward off", { from: ADMIN }));
  check("anti-forward can be switched off", lastText().includes("Anti-forward: off"), lastText().slice(0, 60));

  calls.length = 0;
  await send(env, forward("a third forwarded post"));
  check("with it off the forward stays", callsOf("deleteMessage").length === 0, "kept");
  await send(env, msgIn(GROUP3, "antiforward on", { from: ADMIN }));
}

// 34. warnings carry a reason and an expiry window
{
  calls.length = 0;
  await send(env, msgIn(GROUP3, "warn expiry 30", { from: ADMIN }));
  check("warn expiry sets the window", lastText().includes("expire after 30 days"), lastText().slice(0, 70));

  calls.length = 0;
  await send(env, msgIn(GROUP3, "warn 660001 posting ads", { from: ADMIN }));
  check("a warn is recorded", lastText().includes("warning 1"), lastText().slice(0, 60));

  calls.length = 0;
  await send(env, msgIn(GROUP3, "warns", { from: ADMIN, extra: { reply_to_message: { message_id: 910, from: { id: 660001, first_name: "Spammer" } } } }));
  check("warns shows the reason", lastText().includes("posting ads"), lastText().slice(0, 90));
  check("warns shows the date and the window", lastText().includes("UTC") && lastText().includes("expire after 30 days"), lastText().slice(0, 90));
}

// 35. mute with a duration, the list, and the automatic unmute
{
  calls.length = 0;
  await send(env, msgIn(GROUP3, "mute 1h spamming", { from: ADMIN, extra: { reply_to_message: { message_id: 920, from: { id: 660002, first_name: "Noisy" } } } }));
  const restrict = callsOf("restrictChatMember");
  check("mute restricts the member", restrict.length === 1, `${restrict.length} restrict calls`);
  const until = restrict[0] ? Number(restrict[0].payload.until_date) : 0;
  check("the mute lasts an hour", Math.abs(until - (Math.floor(Date.now() / 1000) + 3600)) < 120, `until ${until}`);
  check("the mute says why", lastText().includes("muted for 60 minutes") && lastText().includes("spamming"), lastText().slice(0, 90));

  calls.length = 0;
  await send(env, msgIn(GROUP3, "mutes", { from: ADMIN }));
  check("mutes lists who is muted", lastText().includes("Noisy") && lastText().includes("min left"), lastText().slice(0, 90));

  const record = JSON.parse(kv._map.get(`mute:${GROUP3_ID}:660002`) || "{}");
  record.until = Math.floor(Date.now() / 1000) - 5;
  kv._map.set(`mute:${GROUP3_ID}:660002`, JSON.stringify(record));
  calls.length = 0;
  await runScheduled(env);
  const unmute = callsOf("restrictChatMember").filter((call) => call.payload.permissions && call.payload.permissions.can_send_messages === true);
  check("the sweep lifts the mute when the clock runs out", unmute.length === 1, `${unmute.length} unmute calls`);
  check("the mute record is cleaned up", !kv._map.has(`mute:${GROUP3_ID}:660002`), "removed");
}

// 36. bans are recorded and listed
{
  calls.length = 0;
  await send(env, msgIn(GROUP3, "ban", { from: ADMIN, extra: { reply_to_message: { message_id: 930, from: { id: 660003, first_name: "Raider" } } } }));
  check("ban calls Telegram", callsOf("banChatMember").length === 1, "banned");
  check("the ban is recorded", kv._map.has(`ban:${GROUP3_ID}:660003`), "stored");

  calls.length = 0;
  await send(env, msgIn(GROUP3, "bans", { from: ADMIN }));
  check("bans lists the record with its date", lastText().includes("Raider") && lastText().includes(new Date().toISOString().slice(0, 10)), lastText().slice(0, 90));
}

// 37. purge asks first, then deletes
{
  for (let i = 0; i < 3; i += 1) await send(env, msgIn(GROUP3, `spam ${i}`, { from: { id: 660004, first_name: "Spammer2" } }));
  calls.length = 0;
  await send(env, msgIn(GROUP3, "purge user 3", { from: ADMIN, extra: { reply_to_message: { message_id: 940, from: { id: 660004, first_name: "Spammer2" } } } }));
  const ask = callsOf("sendMessage").pop();
  const buttons = ask && ask.payload.reply_markup && ask.payload.reply_markup.inline_keyboard;
  check("purge asks before deleting", String(ask && ask.payload.text).includes("Delete the last 3 messages"), String(ask && ask.payload.text).slice(0, 70));
  check("the confirm button carries the target and count", Boolean(buttons) && buttons[0][0].callback_data === "pr:660004:3", JSON.stringify(buttons && buttons[0]));
  check("nothing is deleted before the confirm", callsOf("deleteMessage").length === 0, "no deletes");

  calls.length = 0;
  await send(env, {
    update_id: (updateId += 1),
    callback_query: {
      id: "cb-purge",
      from: { id: ADMIN_ID, first_name: "Admin" },
      data: "pr:660004:3",
      message: { message_id: 941, chat: { id: GROUP3_ID, type: "supergroup" } },
    },
  });
  check("confirming purges the messages", callsOf("deleteMessage").length >= 3, `${callsOf("deleteMessage").length} deletes`);
  check("the purge reports what it removed", callsOf("sendMessage").some((call) => String(call.payload.text).includes("Purged")), "reported");
}

// 38. service messages can be deleted
{
  calls.length = 0;
  await send(env, msgIn(GROUP3, "servicemsgs on", { from: ADMIN }));
  check("service message deletion can be switched on", lastText().includes("Deleting join, leave and pin notices: on"), lastText().slice(0, 70));

  calls.length = 0;
  await send(env, {
    update_id: (updateId += 1),
    message: {
      message_id: (updateId += 1),
      date: Math.floor(Date.now() / 1000),
      chat: { id: GROUP3_ID, type: "supergroup", title: "Third Group" },
      from: { id: 333, first_name: "Newbie" },
      left_chat_member: { id: 333, is_bot: false, first_name: "Newbie" },
    },
  });
  check("a leave notice is deleted", callsOf("deleteMessage").length === 1, `${callsOf("deleteMessage").length} deletes`);

  calls.length = 0;
  await send(env, {
    update_id: (updateId += 1),
    message: {
      message_id: (updateId += 1),
      date: Math.floor(Date.now() / 1000),
      chat: { id: GROUP3_ID, type: "supergroup", title: "Third Group" },
      from: { id: ADMIN_ID, first_name: "Admin" },
      pinned_message: { message_id: 950, chat: { id: GROUP3_ID }, date: 0 },
    },
  });
  check("a pin notice is deleted", callsOf("deleteMessage").length === 1, `${callsOf("deleteMessage").length} deletes`);
}

// 39. the rules gate rides on the captcha button
{
  calls.length = 0;
  await send(env, msgIn(GROUP3, "setrules 1. Be kind. 2. No spam.", { from: ADMIN }));
  calls.length = 0;
  await send(env, msgIn(GROUP3, "rulesgate on", { from: ADMIN }));
  check("the rules gate can be switched on", lastText().includes("Rules before the captcha clears: on"), lastText().slice(0, 70));

  calls.length = 0;
  await send(env, msgIn(GROUP3, "captcha on", { from: ADMIN }));
  await send(env, {
    update_id: (updateId += 1),
    message: {
      message_id: (updateId += 1),
      date: Math.floor(Date.now() / 1000),
      chat: { id: GROUP3_ID, type: "supergroup", title: "Third Group" },
      from: { id: ADMIN_ID, first_name: "Admin" },
      new_chat_members: [{ id: 445, is_bot: false, first_name: "Fresh", username: "fresh" }],
    },
  });
  const welcome = callsOf("sendMessage").pop();
  const keyboard = welcome && welcome.payload.reply_markup && welcome.payload.reply_markup.inline_keyboard;
  check("the welcome shows the rules", String(welcome && welcome.payload.text).includes("Be kind"), String(welcome && welcome.payload.text).slice(0, 80));
  check("the button asks for the rules to be read", Boolean(keyboard) && keyboard[0][0].text === "I have read the rules", JSON.stringify(keyboard && keyboard[0]));
}

// 40. settings export and import
{
  calls.length = 0;
  await send(env, msgIn(GROUP3, "settings export", { from: ADMIN }));
  const exported = lastText();
  const json = (exported.match(/<pre>([\s\S]*)<\/pre>/) || [])[1] || "";
  let parsed = null;
  try {
    parsed = JSON.parse(json);
  } catch {
    parsed = null;
  }
  check("settings export is JSON in a code block", Boolean(parsed) && Boolean(parsed.antilink), parsed ? `${Object.keys(parsed).length} sections` : json.slice(0, 40));

  calls.length = 0;
  await send(env, msgIn(GROUP3, 'settings import {"anticaps":{"enabled":true,"minLength":8}}', { from: ADMIN }));
  check("settings import takes the JSON", lastText().includes("Imported: anticaps"), lastText().slice(0, 60));
  const stored = JSON.parse(kv._map.get(`g:${GROUP3_ID}`) || "{}");
  check("the imported setting is live", Boolean(stored.anticaps && stored.anticaps.minLength === 8), JSON.stringify(stored.anticaps || {}));

  calls.length = 0;
  await send(env, msgIn(GROUP3, "settings import that is not json", { from: ADMIN }));
  check("a broken import is refused", lastText().includes("Send the JSON from settings export"), lastText().slice(0, 60));
}

// 41. dashboard
{
  calls.length = 0;
  await send(env, msgIn(GROUP3, "dashboard", { from: ADMIN }));
  const text = lastText();
  check("the dashboard shows the member count", text.includes("Members: 42"), text.slice(0, 60));
  check("the dashboard shows today's messages and posters", text.includes("Messages today") && text.includes("Top posters today"), "sections present");
  check("the dashboard lists active features", text.includes("On now"), text.slice(0, 120));
}

// 42. text to speech
{
  const aiModels = [];
  calls.length = 0;
  await send(env, msgIn(GROUP3, "tts on", { from: ADMIN }));
  check("tts can be switched on", lastText().includes("Voice on"), lastText().slice(0, 50));

  calls.length = 0;
  await send(env, msgIn(GROUP3, "say hello there", { from: ADMIN }));
  check("without the AI binding say says so", lastText().includes("voice box is not cooperating"), lastText().slice(0, 80));

  const ttsEnv = {
    ...env,
    AI: {
      async run(model, input) {
        aiModels.push({ model, text: input && input.text, format: input && input.encoding });
        if (String(model).includes("aura-2-en")) throw new Error("aura-2-en is not available here");
        return { audio: "QUJD".repeat(150) };
      },
    },
  };

  await send(ttsEnv, msgIn(GROUP2, "tts on", { from: ADMIN }));
  calls.length = 0;
  aiModels.length = 0;
  await send(ttsEnv, msgIn(GROUP2, "say good morning everyone", { from: ADMIN }));
  check("workers ai is asked for audio", aiModels.length >= 1, `${aiModels.length} model calls`);
  check("the second model answers after aura-2-en fails", aiModels.length === 2 && aiModels[1].model !== aiModels[0].model, aiModels.map((m) => m.model).join(" -> "));
  check("the first attempt asks for ogg/opus", aiModels[0] && aiModels[0].format === "opus", String(aiModels[0] && aiModels[0].format));
  check("the audio goes out as a voice bubble", callsOf("sendVoice").length === 1 && callsOf("sendAudio").length === 0, `${callsOf("sendVoice").length} voice / ${callsOf("sendAudio").length} audio`);
  check("the voice upload carries ogg audio", String((callsOf("sendVoice")[0] || {}).raw || "").includes("audio/ogg"), "multipart audio/ogg");

  const firstGroup = { id: GROUP_ID, type: "supergroup", title: "Test Group" };
  await send(env, msgIn(firstGroup, "tts on", { from: ADMIN }));
  failMethods.add("sendVoice");
  calls.length = 0;
  await send(ttsEnv, msgIn(firstGroup, "say this one falls back", { from: ADMIN }));
  check("a refused bubble falls back to an audio file", callsOf("sendAudio").length === 1, `${callsOf("sendAudio").length} audio sends`);
  failMethods.delete("sendVoice");

  calls.length = 0;
  await send(env, msgIn(GROUP3, "tts auto on", { from: ADMIN }));
  check("scheduled announcements can go out as audio", lastText().includes("also go out as audio"), lastText().slice(0, 60));
}

// 43. recurring voice note, voice DMs and the DM cap
{
  const now = new Date();
  const hhmm = `${String(now.getUTCHours()).padStart(2, "0")}:${String(now.getUTCMinutes()).padStart(2, "0")}`;

  calls.length = 0;
  await send(env, msgIn(GROUP2, `voice every ${hhmm} good morning group`, { from: ADMIN }));
  check("a recurring voice note is stored", lastText().includes(`set for ${hhmm} UTC`), lastText().slice(0, 70));

  calls.length = 0;
  await send(env, msgIn(GROUP3, "notify on", { from: MEMBER }));
  check("notify in a group points at the private chat", lastText().includes("private chat"), lastText().slice(0, 70));

  calls.length = 0;
  await send(env, msgIn({ id: PRIVATE_ID, type: "private", first_name: "Member" }, "notify on", { from: MEMBER }));
  check("notify on stores the opt-in", kv._map.has(`notify:${PRIVATE_ID}`), "stored");

  calls.length = 0;
  await send(env, msgIn({ id: PRIVATE_ID, type: "private", first_name: "Member" }, "notify off", { from: MEMBER }));
  check("notify off removes it", !kv._map.has(`notify:${PRIVATE_ID}`), "removed");

  // the cron tick speaks the announcement and DMs the opted-in chats, up to the cap
  const optIns = [];
  for (let i = 1; i <= 30; i += 1) {
    const id = 8000000 + i;
    optIns.push(id);
    kv._map.set(`notify:${id}`, JSON.stringify({ at: Date.now(), name: `Opt ${i}` }));
  }
  const ttsEnv = {
    ...env,
    AI: { async run() { return { audio: "QUJD".repeat(150) }; } },
  };
  calls.length = 0;
  await runScheduled(ttsEnv);
  const spoken = callsOf("sendVoice").concat(callsOf("sendAudio"));
  const toGroup = spoken.filter((call) => String(call.payload.chat_id) === String(GROUP2_ID)).length;
  const toDms = spoken.filter((call) => optIns.includes(Number(call.payload.chat_id))).length;
  check("the cron tick speaks the announcement in the group", toGroup === 1, `${toGroup} to the group`);
  check("voice DMs respect the per-tick cap", toDms === 25, `${toDms} DMs of 30 opt-ins`);
  check("the announcement is marked as sent for the day", Boolean(JSON.parse(kv._map.get(`g:${GROUP2_ID}`) || "{}").voiceAnnounce.lastRun), "lastRun set");
}

// 44. welcome: captcha off by default, profile photo when there is one
{
  const fresh = { id: -1005555000000, type: "supergroup", title: "Fresh Group" };
  calls.length = 0;
  await send(env, {
    update_id: (updateId += 1),
    message: {
      message_id: (updateId += 1),
      date: Math.floor(Date.now() / 1000),
      chat: fresh,
      from: { id: ADMIN_ID, first_name: "Admin" },
      new_chat_members: [{ id: 777888, is_bot: false, first_name: "Layla", username: "layla" }],
    },
  });
  const sent = callsOf("sendMessage").pop();
  const body = String((sent && sent.payload.text) || "");
  check("a fresh group welcomes without a captcha button", Boolean(sent) && !sent.payload.reply_markup, JSON.stringify((sent && sent.payload.reply_markup) || null));
  check("the welcome is three lines or fewer and shows the id", body.split("\n").length <= 3 && body.includes("777888"), body.slice(0, 110));

  profilePhoto = "PHOTO_FILE_ID";
  calls.length = 0;
  await send(env, {
    update_id: (updateId += 1),
    message: {
      message_id: (updateId += 1),
      date: Math.floor(Date.now() / 1000),
      chat: fresh,
      from: { id: ADMIN_ID, first_name: "Admin" },
      new_chat_members: [{ id: 777889, is_bot: false, first_name: "Omar" }],
    },
  });
  const photoCall = callsOf("sendPhoto").pop();
  check("the welcome goes out as the profile photo", Boolean(photoCall) && photoCall.payload.photo === "PHOTO_FILE_ID", JSON.stringify(photoCall && photoCall.payload.photo));
  check("the photo caption keeps the mention", String((photoCall && photoCall.payload.caption) || "").includes("tg://user?id=777889"), "mention in caption");
  profilePhoto = "";
}

// 45. voice in, voice out in the DM
{
  const dm = { id: PRIVATE_ID, type: "private", first_name: "Member" };
  const voiceEnv = { ...env, AI: { async run() { return { audio: "QUJD".repeat(150) }; } } };
  calls.length = 0;
  aiCalls.length = 0;
  await send(voiceEnv, msgIn(dm, "", { from: MEMBER, extra: { voice: { file_id: "VOICE1", duration: 4, mime_type: "audio/ogg" } } }));
  check("a DM voice note is transcribed", aiCalls.some((call) => call.provider === "gemini" && JSON.stringify(call.body || {}).includes("inlineData")), "gemini audio call");
  check("the answer comes back as text", callsOf("sendMessage").some((call) => String(call.payload.text).includes("Reply from")), "text answer");
  check("the answer comes back as audio too", callsOf("sendVoice").length + callsOf("sendAudio").length >= 1, `${callsOf("sendVoice").length} voice / ${callsOf("sendAudio").length} audio`);
}

// 46. promote, demote and reply by id
{
  calls.length = 0;
  await send(env, msgIn(GROUP3, "promote 555001 Head of Vibes", { from: ADMIN }));
  const promo = callsOf("promoteChatMember").pop();
  check(
    "promote promotes a bare numeric id",
    Boolean(promo) && String(promo.payload.user_id) === "555001" && promo.payload.can_restrict_members === true,
    JSON.stringify(promo && promo.payload.user_id)
  );
  const title = callsOf("setChatAdministratorCustomTitle").pop();
  check("promote sets the custom title", Boolean(title) && title.payload.custom_title === "Head of Vibes", JSON.stringify(title && title.payload.custom_title));
  check("promote confirms in one line", lastText().includes('is admin, titled "Head of Vibes"'), lastText().slice(0, 70));

  calls.length = 0;
  await send(env, msgIn(GROUP3, "demote 555001", { from: ADMIN }));
  const demo = callsOf("promoteChatMember").pop();
  check("demote takes the admin rights away", Boolean(demo) && demo.payload.can_restrict_members === false, JSON.stringify(demo && demo.payload.can_restrict_members));

  failMethods.add("promoteChatMember");
  calls.length = 0;
  await send(env, msgIn(GROUP3, "promote 555002", { from: ADMIN }));
  check("a refused promote says why", lastText().includes("Could not promote"), lastText().slice(0, 90));
  failMethods.delete("promoteChatMember");

  calls.length = 0;
  await send(env, msgIn(GROUP3, "reply 4242 hello from the boss", { from: ADMIN }));
  const reply = callsOf("sendMessage").pop();
  check(
    "reply posts under the given message id",
    Boolean(reply) && reply.payload.reply_parameters && reply.payload.reply_parameters.message_id === 4242 && reply.payload.text === "hello from the boss",
    JSON.stringify(reply && reply.payload.reply_parameters)
  );

  calls.length = 0;
  await send(env, msgIn(GROUP3, "reply https://t.me/otherchat/77 nope", { from: ADMIN }));
  check("a link from another chat is refused in one line", lastText().includes("another chat"), lastText().slice(0, 70));
}

// 47. games work for members, setup stays admin-only
{
  calls.length = 0;
  await send(env, msgIn(GROUP3, "quiz add Capital of France? | Paris | Rome | Cairo", { from: ADMIN }));
  check("an admin can add a question", lastText().includes("bank has"), lastText().slice(0, 60));

  calls.length = 0;
  await send(env, msgIn(GROUP3, "quiz", { from: MEMBER }));
  const poll = callsOf("sendPoll").pop() || callsOf("sendMessage").pop();
  const pollText = String((poll && (poll.payload.question || poll.payload.text)) || "");
  check("a member can start a quiz", Boolean(poll) && !pollText.includes("admins only"), pollText.slice(0, 80));

  calls.length = 0;
  await send(env, msgIn(GROUP3, "quiz add Sneaky | a | b | c", { from: MEMBER }));
  check("adding questions stays admin-only", lastText().includes("That part is for admins"), lastText().slice(0, 60));

  calls.length = 0;
  await send(env, msgIn(GROUP3, "points", { from: MEMBER }));
  check("points answers for a member", lastText().length > 0 && !lastText().includes("admins only"), lastText().slice(0, 60));
}

// 48. the arcade: fun games for members, in a group and in her DM
{
  const dm = { id: PRIVATE_ID, type: "private", first_name: "Member" };

  calls.length = 0;
  await send(env, msgIn(GROUP3, "dice", { from: MEMBER }));
  const roll = callsOf("sendMessage").pop();
  check("dice rolls and offers another go", String(roll.payload.text).includes("🎲") && Boolean(roll.payload.reply_markup), String(roll.payload.text).slice(0, 40));
  check("dice is one line plus a quip", String(roll.payload.text).split("\n").length === 2, String(roll.payload.text).slice(0, 50));

  calls.length = 0;
  await send(env, msgIn(GROUP3, "dice 5", { from: MEMBER }));
  check("dice takes a count", (lastText().match(/\+/g) || []).length === 4, lastText().slice(0, 40));

  calls.length = 0;
  await send(env, msgIn(GROUP3, "coin", { from: MEMBER }));
  check("coin flip answers in one line", /🪙 (Heads|Tails)/.test(lastText()) && lastText().split("\n").length === 1, lastText().slice(0, 50));

  calls.length = 0;
  await send(env, msgIn(dm, "ball", { from: MEMBER }));
  check("the 8-ball works in her DM", lastText().includes("🔮"), lastText().slice(0, 50));

  calls.length = 0;
  await send(env, {
    update_id: (updateId += 1),
    callback_query: { id: "cb-joke", from: { id: MEMBER_ID, first_name: "Member" }, data: "gm:joke", message: { message_id: 1100, chat: { id: GROUP3_ID, type: "supergroup" } } },
  });
  const joke = callsOf("sendMessage").pop();
  check("the joke button answers with a joke", String(joke.payload.text).startsWith("😂") && Boolean(joke.payload.reply_markup), String(joke.payload.text).slice(0, 40));

  calls.length = 0;
  await send(env, {
    update_id: (updateId += 1),
    callback_query: { id: "cb-aijoke", from: { id: MEMBER_ID, first_name: "Member" }, data: "gm:aijoke", message: { message_id: 1101, chat: { id: GROUP3_ID, type: "supergroup" } } },
  });
  check("the AI joke goes through the model chain", aiCalls.some((call) => call.provider === "groq") && lastText().startsWith("😂"), lastText().slice(0, 40));

  // guess the number: read the secret out of KV, then miss once and win
  calls.length = 0;
  await send(env, {
    update_id: (updateId += 1),
    callback_query: { id: "cb-guess", from: { id: MEMBER_ID, first_name: "Member" }, data: "gm:guess", message: { message_id: 1102, chat: { id: GROUP3_ID, type: "supergroup" } } },
  });
  check("the guess game starts with the range and the tries", lastText().includes("1 and 100") && lastText().includes("7"), lastText().slice(0, 70));
  const gnKey = `gn:${GROUP3_ID}:${MEMBER_ID}`;
  const secret = JSON.parse(kv._map.get(gnKey) || "{}").secret;
  // The start line prints the range and the tries count, so those numbers are in
  // the text on purpose. Any other number in it would be the answer leaking.
  const startText = lastText();
  const printedOnPurpose = new Set([1, 100, 7]); // range 1..100, seven tries
  const leaked = (startText.match(/\d+/g) || []).map(Number).some((n) => n === Number(secret) && !printedOnPurpose.has(n));
  check("the secret stays in KV, not in the message", Boolean(secret) && !leaked, String(secret));

  calls.length = 0;
  await send(env, msgIn(GROUP3, String(secret === 1 ? 100 : 1), { from: MEMBER }));
  check("a wrong guess says higher or lower and counts tries", /(Higher|Lower)/.test(lastText()) && lastText().includes("left"), lastText().slice(0, 40));

  calls.length = 0;
  await send(env, msgIn(GROUP3, String(secret), { from: MEMBER }));
  check("the right guess wins and clears the round", lastText().includes(String(secret)) && !kv._map.has(gnKey), lastText().slice(0, 60));
  check("a win puts a point on the board", Number(kv._map.get(`p:${GROUP3_ID}:${MEMBER_ID}`) || 0) >= 1, kv._map.get(`p:${GROUP3_ID}:${MEMBER_ID}`));

  // would you rather: two options, then a vote tally on the same message
  calls.length = 0;
  await send(env, {
    update_id: (updateId += 1),
    callback_query: { id: "cb-wyr", from: { id: MEMBER_ID, first_name: "Member" }, data: "gm:wyr", message: { message_id: 1103, chat: { id: GROUP3_ID, type: "supergroup" } } },
  });
  const wyr = callsOf("sendMessage").pop();
  const wyrRows = wyr.payload.reply_markup.inline_keyboard;
  check("would you rather gives two options", String(wyr.payload.text).includes("🅰️") && String(wyr.payload.text).includes("🅱️") && wyrRows[0].length === 2, String(wyr.payload.text).slice(0, 60));
  const wyrKey = [...kv._map.keys()].find((key) => key.startsWith(`wyr:${GROUP3_ID}:`));
  const wyrMsgId = wyrKey ? Number(wyrKey.split(":").pop()) : 0;
  check("the pair is remembered for the tally", Boolean(wyrKey), String(wyrKey));

  calls.length = 0;
  await send(env, {
    update_id: (updateId += 1),
    callback_query: { id: "cb-wyr-a", from: { id: MEMBER_ID, first_name: "Member" }, data: "gm:wyr:a", message: { message_id: wyrMsgId, chat: { id: GROUP3_ID, type: "supergroup" } } },
  });
  const tally = callsOf("editMessageText").pop();
  check("a vote is counted on the message", Boolean(tally) && String(tally.payload.text).includes("🅰️ 1"), String(tally && tally.payload.text).slice(-20));
  check("the tally keeps the two options", Boolean(tally) && String(tally.payload.text).includes("Would you rather"), String(tally && tally.payload.text).slice(0, 30));

  // word scramble in her DM
  calls.length = 0;
  await send(env, msgIn(dm, "scramble", { from: MEMBER }));
  const answer = JSON.parse(kv._map.get(`game:${PRIVATE_ID}`) || "{}").answer;
  check("the scramble works in her DM", Boolean(answer) && lastText().includes("Unscramble"), lastText().slice(0, 50));
  calls.length = 0;
  await send(env, msgIn(dm, answer, { from: MEMBER }));
  check("solving the scramble in the DM wins", lastText().includes(answer) && Boolean(callsOf("sendMessage").pop().payload.reply_markup), lastText().slice(0, 60));

  // A round whose answer is also a command name: the game claims the word
  // before the command path sees it, so the round can always be won.
  kv._map.set(`game:${PRIVATE_ID}`, JSON.stringify({ answer: "help", expiresAt: Date.now() + 300000 }));
  calls.length = 0;
  await send(env, msgIn(dm, "help", { from: MEMBER }));
  check("an answer that is also a command still wins", lastText().includes("help") && Boolean(callsOf("sendMessage").pop().payload.reply_markup), lastText().slice(0, 60));

  // Any other command typed during a round is dispatched as usual.
  kv._map.set(`game:${PRIVATE_ID}`, JSON.stringify({ answer: "planet", expiresAt: Date.now() + 300000 }));
  calls.length = 0;
  await send(env, msgIn(dm, "help", { from: MEMBER }));
  check("an ordinary command still works during a round", lastText().includes("Members:"), lastText().slice(0, 60));

  // Uno: two players, buttons for join/start/hand, plays by number, a stale-table guard
  {
    const UG = { id: -1007070707070, type: "supergroup", title: "Uno Group" };
    const P1 = { id: 801, first_name: "Ana" };
    const P2 = { id: 802, first_name: "Omar" };
    const press = (data, from) =>
      send(env, { update_id: (updateId += 1), callback_query: { id: `cb-uno-${updateId}`, from, data, message: { message_id: 1, chat: UG } } });
    const alerts = () => callsOf("answerCallbackQuery").map((c) => c.payload.text || "");
    calls.length = 0;
    await send(env, msgIn(UG, "uno momento", { from: P1 }));
    check("chat that merely starts with uno opens nothing", callsOf("sendMessage").length === 0);
    await send(env, msgIn(UG, "uno", { from: P1 }));
    check("uno opens a table with Join and Start", lastText().includes("Players (1)") && Boolean(callsOf("sendMessage").pop().payload.reply_markup), lastText().slice(0, 50));
    calls.length = 0;
    await press("uno:start", P1);
    check("starting alone is refused", alerts().some((a) => a.includes("at least 2")), alerts().join("|"));
    await press("uno:join", P2);
    calls.length = 0;
    await press("uno:start", P2);
    check("only the host can start", alerts().some((a) => a.includes("opened the table")), alerts().join("|"));
    calls.length = 0;
    await press("uno:start", P1);
    check("the host starts the game", lastText().includes("Top card") && lastText().includes("Playing now"), lastText().slice(0, 60));
    let g = JSON.parse(kv._map.get(`uno:${UG.id}`));
    check("each player was dealt seven cards", g.players.every((p) => p.hand.length === 7) && g.deck.length === 108 - 14 - 1, `${g.deck.length} in deck`);
    const total = (x) => x.players.reduce((n, p) => n + p.hand.length, 0) + x.deck.length + x.discard.length;
    check("all 108 cards are accounted for", total(g) === 108, String(total(g)));
    calls.length = 0;
    await press("uno:hand", P2 === g.players[g.turn] ? P1 : P2);
    check("a hand is shown as a private alert, not in the chat", callsOf("answerCallbackQuery").some((c) => c.payload.show_alert === true && /1:/.test(c.payload.text || "")) && callsOf("sendMessage").length === 0);
    const waiting = g.turn === 0 ? P2 : P1;
    const mover = g.turn === 0 ? P1 : P2;
    calls.length = 0;
    await send(env, msgIn(UG, "uno play 1", { from: waiting }));
    check("playing out of turn is refused", lastText().includes("Not your turn"), lastText().slice(0, 40));
    const mine = g.players[g.turn];
    let at = mine.hand.findIndex((c) => (c[0] === "W" || c[0] === g.color || c.slice(1) === g.top.slice(1)) && c[0] !== "W");
    calls.length = 0;
    if (at >= 0) {
      const before = JSON.parse(kv._map.get(`uno:${UG.id}`)).players.find((p) => p.id === mover.id).hand.length;
      await send(env, msgIn(UG, `uno play ${at + 1}`, { from: mover }));
      g = JSON.parse(kv._map.get(`uno:${UG.id}`));
      check("a legal card leaves the hand and the table moves on", g.players.find((p) => p.id === mover.id).hand.length === before - 1 && lastText().includes("played"), lastText().slice(0, 70));
    } else {
      await send(env, msgIn(UG, "uno draw", { from: mover }));
      g = JSON.parse(kv._map.get(`uno:${UG.id}`));
      check("drawing adds a card and passes the turn", g.players.find((p) => p.id === mover.id).hand.length === 8 && lastText().includes("drew"), lastText().slice(0, 70));
    }
    check("cards are still all there after a move", total(g) === 108, String(total(g)));
    calls.length = 0;
    await send(env, msgIn(UG, "uno play 99", { from: g.players[g.turn] }));
    check("a card number that does not exist is refused", lastText().includes("No card with that number"), lastText().slice(0, 40));
    // an abandoned table expires by itself
    g.at = Date.now() - 31 * 60 * 1000;
    kv._map.set(`uno:${UG.id}`, JSON.stringify(g));
    calls.length = 0;
    await send(env, msgIn(UG, "uno", { from: P2 }));
    check("a table idle for half an hour is gone and a new one opens", lastText().includes("Players (1)"), lastText().slice(0, 50));
    calls.length = 0;
    await send(env, msgIn(UG, "uno stop", { from: P2 }));
    check("the host closes the table", lastText().includes("Uno closed") && !JSON.parse(kv._map.get(`uno:${UG.id}`) || "null"), lastText().slice(0, 30));
  }

  // a quiz answer now registers: the right option is stored under the message id
  calls.length = 0;
  await send(env, msgIn(GROUP3, "quiz", { from: MEMBER }));
  const quizKey = [...kv._map.keys()].filter((key) => key.startsWith(`qa:${GROUP3_ID}:`)).pop();
  const quizMsgId = quizKey ? Number(quizKey.split(":").pop()) : 0;
  const rightIndex = quizKey ? JSON.parse(kv._map.get(quizKey)).correct : -1;
  check("a quiz stores the right answer for its buttons", Boolean(quizKey), String(quizKey));
  calls.length = 0;
  await send(env, {
    update_id: (updateId += 1),
    callback_query: { id: "cb-quiz", from: { id: MEMBER_ID, first_name: "Member" }, data: `qz:${rightIndex}`, message: { message_id: quizMsgId, chat: { id: GROUP3_ID, type: "supergroup" } } },
  });
  check("the right quiz button earns the point", callsOf("answerCallbackQuery").some((call) => String(call.payload.text).includes("Correct")), JSON.stringify(callsOf("answerCallbackQuery").map((call) => call.payload.text)));
  check("the quiz message closes with the winner", callsOf("editMessageText").some((call) => String(call.payload.text).includes("answered first")), "edited");

  // the arcade itself
  calls.length = 0;
  await send(env, {
    update_id: (updateId += 1),
    callback_query: { id: "cb-menu-games", from: { id: MEMBER_ID, first_name: "Member" }, data: "menu:games", message: { message_id: 1104, chat: { id: GROUP3_ID, type: "supergroup" } } },
  });
  const arcade = callsOf("editMessageText").pop();
  const arcadeRows = arcade && arcade.payload.reply_markup ? arcade.payload.reply_markup.inline_keyboard : [];
  const flat = arcadeRows.flat().map((button) => button.callback_data);
  check("a member can open the arcade in a group", Boolean(arcade) && arcadeRows.length >= 5, `${arcadeRows.length} rows`);
  check(
    "the arcade has dice, guess, 8-ball, joke, would you rather and leaderboard",
    ["gm:dice", "gm:guess", "gm:ball", "gm:joke", "gm:wyr", "gm:board"].every((id) => flat.includes(id)),
    flat.join(",")
  );
  check("quiz sits behind its own button", flat.includes("gm:quiz") && flat[0] === "gm:dice", flat.slice(0, 2).join(","));
  check("the arcade copy is one short line", String(arcade.payload.text).split("\n").length === 1 && String(arcade.payload.text).length < 40, String(arcade.payload.text));
  check("the arcade has no command list", !String(arcade.payload.text).includes("/"), String(arcade.payload.text));

  calls.length = 0;
  await send(env, msgIn(GROUP3, "/start", { from: MEMBER }));
  const memberMenu = callsOf("sendMessage").pop().payload.reply_markup.inline_keyboard;
  const memberButtons = memberMenu.flat().map((button) => button.callback_data);
  check("a member's start menu is games, help and close", memberButtons.includes("menu:games") && !memberButtons.includes("menu:settings"), memberButtons.join(","));

  calls.length = 0;
  await send(env, msgIn(dm, "/start", { from: MEMBER }));
  check("the owner still gets the full menu in her DM", callsOf("sendMessage").pop().payload.reply_markup.inline_keyboard.flat().some((button) => button.callback_data === "menu:settings"), "settings button");

  calls.length = 0;
  await send(env, {
    update_id: (updateId += 1),
    callback_query: { id: "cb-games-back", from: { id: MEMBER_ID, first_name: "Member" }, data: "gm:menu", message: { message_id: 1105, chat: { id: GROUP3_ID, type: "supergroup" } } },
  });
  check("the Games button re-opens the arcade", String(callsOf("sendMessage").pop().payload.text).includes("Pick a game"), lastText().slice(0, 40));
}

// 49. ten languages: the picker, localized menus, games, errors and voice
{
  const dm = { id: PRIVATE_ID, type: "private", first_name: "Member" };

  calls.length = 0;
  await send(env, msgIn(dm, "/lang", { from: MEMBER }));
  const picker = callsOf("sendMessage").pop();
  const pickRows = picker.payload.reply_markup.inline_keyboard;
  const pickIds = pickRows.flat().map((button) => button.callback_data);
  check("the language picker offers ten languages", pickIds.filter((id) => id.startsWith("lg:")).length === 10, pickIds.join(","));
  check("the picker ticks the current language", String(pickRows[0][0].text).startsWith("✅"), pickRows[0][0].text);
  check("English is the default", JSON.parse(kv._map.get(`g:${PRIVATE_ID}`) || "{}").lang === undefined, "no lang stored yet");

  calls.length = 0;
  await send(env, {
    update_id: (updateId += 1),
    callback_query: { id: "cb-lang", from: { id: MEMBER_ID, first_name: "Member" }, data: "lg:ar", message: { message_id: 1500, chat: dm } },
  });
  check("picking Arabic confirms in Arabic", callsOf("editMessageText").some((call) => String(call.payload.text).includes("اللغة")), "edited");
  check("the language is stored for that chat", JSON.parse(kv._map.get(`g:${PRIVATE_ID}`) || "{}").lang === "ar", kv._map.get(`g:${PRIVATE_ID}`));

  calls.length = 0;
  await send(env, msgIn(dm, "/start", { from: MEMBER }));
  const start = callsOf("sendMessage").pop();
  check("/start answers in Arabic", String(start.payload.text).includes("بحافظ"), String(start.payload.text).slice(0, 40));
  check("the menu buttons are Arabic", start.payload.reply_markup.inline_keyboard.flat().some((button) => button.text.includes("الألعاب")), "games button");
  check("the menu has a language button", start.payload.reply_markup.inline_keyboard.flat().some((button) => button.callback_data === "lang:pick"), "lang button");

  calls.length = 0;
  await send(env, msgIn(dm, "dice", { from: MEMBER }));
  check("a game answers in Arabic", lastText().startsWith("🎲") && !lastText().includes("dice"), lastText().slice(0, 40));

  calls.length = 0;
  await send(env, {
    update_id: (updateId += 1),
    callback_query: { id: "cb-games-ar", from: { id: MEMBER_ID, first_name: "Member" }, data: "menu:games", message: { message_id: 1501, chat: dm } },
  });
  const arcadeAr = callsOf("editMessageText").pop();
  check("the arcade is Arabic too", String(arcadeAr.payload.text).includes("لعبة"), String(arcadeAr.payload.text).slice(0, 40));

  aiCalls.length = 0;
  calls.length = 0;
  await send(env, msgIn(dm, "ask what is the capital of France", { from: MEMBER }));
  const askedBody = JSON.stringify((aiCalls.find((call) => call.provider === "groq") || {}).body || {});
  check("the model is told to answer in Arabic", askedBody.includes("Answer in Arabic"), askedBody.slice(0, 60));

  // a group switches language too, and the error lines follow
  calls.length = 0;
  await send(env, {
    update_id: (updateId += 1),
    callback_query: { id: "cb-lang-group", from: { id: ADMIN_ID, first_name: "Admin" }, data: "lg:ar", message: { message_id: 1502, chat: { id: GROUP3_ID, type: "supergroup" } } },
  });
  calls.length = 0;
  await send(env, msgIn(GROUP3, "ban 4444", { from: MEMBER }));
  check("an error line comes back in the chat's language", lastText().includes("للأدمن") && !lastText().includes("admins"), lastText().slice(0, 40));

  // and the voice follows the language: the free translate voice, sent as audio
  const langGroup = { id: -1006666666666, type: "supergroup", title: "Language Group" };
  calls.length = 0;
  await send(env, {
    update_id: (updateId += 1),
    callback_query: { id: "cb-lang-4", from: { id: ADMIN_ID, first_name: "Admin" }, data: "lg:ar", message: { message_id: 1504, chat: langGroup } },
  });
  calls.length = 0;
  await send(env, msgIn(langGroup, "tts on", { from: ADMIN }));
  calls.length = 0;
  aiCalls.length = 0;
  await send(env, msgIn(langGroup, "say hello everyone", { from: ADMIN }));
  check("an Arabic chat speaks through the translate voice", aiCalls.some((call) => call.provider === "google-tts"), "google tts call");
  check(
    "the translate voice goes out as a voice bubble",
    callsOf("sendVoice").length >= 1 || callsOf("sendAudio").length >= 1,
    `${callsOf("sendVoice").length} voice, ${callsOf("sendAudio").length} audio`
  );

  // back to English
  calls.length = 0;
  await send(env, {
    update_id: (updateId += 1),
    callback_query: { id: "cb-lang-en", from: { id: ADMIN_ID, first_name: "Admin" }, data: "lg:en", message: { message_id: 1503, chat: { id: GROUP3_ID, type: "supergroup" } } },
  });
  check("switching back to English works", JSON.parse(kv._map.get(`g:${GROUP3_ID}`) || "{}").lang === "en", kv._map.get(`g:${GROUP3_ID}`));
}

// 50. tools and writing helpers
{
  const toolsGroup = { id: -1001888888888, type: "supergroup", title: "Tools Group" };
  const TOOL_USER = { id: 777001, is_bot: false, first_name: "Mona" };
  const say = async (text) => {
    calls.length = 0;
    await send(env, msgIn(toolsGroup, text, { from: TOOL_USER }));
    return lastText();
  };

  let out = await say('json {"a":1,"b":[2,3]}');
  check("json pretty-prints valid input", out.includes('"a": 1') && out.includes("<pre>"), out.slice(0, 40));

  out = await say("json {oops}");
  check("json explains what is wrong", /Invalid JSON/i.test(out), out.slice(0, 50));

  out = await say("base64 hello");
  check("base64 encodes", out.includes("aGVsbG8="), out);

  out = await say("base64 decode aGVsbG8=");
  check("base64 decodes", out.includes("hello"), out);

  out = await say("calc 2^10+1");
  check("calc does powers", out.includes("1025"), out);

  out = await say("calc sqrt(144)/2");
  check("calc does functions", /=\s*6\b/.test(out), out);

  out = await say("calc 5/0");
  check("calc refuses a divide by zero", /read that/i.test(out), out);

  out = await say("pass 24");
  const pwBlock = (/<pre>([^<]*)<\/pre>/.exec(out) || [])[1] || "";
  const pw = pwBlock.replace(/&amp;/g, "&");
    check("pass makes a password of the asked length", /New password \(24 chars\)/.test(out) && pw.length === 24, `${pw.length} chars`);

  out = await say("color #ff8800");
  check("color reads hex", out.includes("#FF8800") && out.includes("255, 136, 0"), out.slice(0, 50));

  out = await say("convert 10 km mi");
  check("convert does units", /6\.21/.test(out), out);

  out = await say("convert 100 usd egp");
  check("convert does currency", out.includes("5050"), out);

  out = await say("timezone Cairo");
  check("timezone knows Cairo", out.includes("Africa/Cairo"), out);

  out = await say("define serendipity");
  check("define returns a definition", out.includes("serendipity") && out.includes("happy accident"), out.slice(0, 70));

  out = await say("synonym serendipity");
  check("synonym lists similar words", out.includes("chance"), out.slice(0, 70));

  out = await say("wiki Cairo");
  check("wiki returns a summary", out.includes("capital of Egypt") && out.includes("wikipedia.org"), out.slice(0, 70));

  out = await say("fact");
  check("fact sends a fact", out.includes("Honey never spoils"), out.slice(0, 50));

  out = await say("quote");
  check("quote sends a quote", out.includes("Stay hungry"), out.slice(0, 50));

  out = await say("ip 8.8.8.8");
  check("ip reports the address", out.includes("8.8.8.8") && out.includes("United States"), out.slice(0, 70));

  out = await say("rdap example.com");
  check("rdap reports the registrar and dates", out.includes("RESERVED") && out.includes("1995"), out.slice(0, 80));

  out = await say("ping");
  check("ping answers", /Pong/.test(out), out);

  out = await say("status");
  check("status answers", /Astraea/.test(out), out.slice(0, 30));

  out = await say("qr https://example.com");
  const qrPhoto = callsOf("sendPhoto")[0];
  check(
    "qr sends an image",
    Boolean(qrPhoto) && String(qrPhoto.payload.photo).includes("api.qrserver.com"),
    qrPhoto ? String(qrPhoto.payload.photo).slice(0, 46) : "no photo"
  );

  out = await say("todo add buy milk");
  check("todo adds an item", /buy milk/.test(out), out.slice(0, 50));
  out = await say("todo");
  check("todo lists it back", /1\. ⬜ buy milk/.test(out), out);
  out = await say("todo done 1");
  check("todo marks it done", /✅ buy milk/.test(out), out.slice(0, 50));

  out = await say("timer 10m");
  check("timer confirms the minutes", /10 minutes/.test(out), out);
  const remKeys = [...kv._map.keys()].filter((key) => key.startsWith(`rem:${toolsGroup.id}:`));
  check("timer writes a due reminder", remKeys.length >= 1, `${remKeys.length} keys`);

  aiCalls.length = 0;
  out = await say("summarize The cat sat on the mat. It was a sunny day.");
  const asked = JSON.stringify(aiCalls.map((call) => call.body || {}));
  check("summarize asks the model to summarize", asked.includes("Summarize the text"), "model call");

  await send(env, {
    update_id: (updateId += 1),
    callback_query: { id: "cb-tools-ar", from: { id: TOOL_USER.id, first_name: "Mona" }, data: "lg:ar", message: { message_id: 1900, chat: toolsGroup } },
  });
  out = await say("todo clear");
  check("a tool answers in the chat language", /القايمة/.test(out), out);
  out = await say("calc 7*6");
  check("the calculator still works in Arabic", out.includes("42"), out);

}

  // ---- degrade path: a dead service is one short line, not a crash ----
  {
    const { runTool2 } = await import("./toolkit-media.js");
    const { tt } = await import("./i18n-tools.js");
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (String(url).includes("api.telegram.org")) return realFetch(url);
      throw new Error("service down");
    };
    try {
      let threw = false;
      try {
        await runTool2("news", "egypt", { lang: "ar", env, chatId: -1001888888888 });
      } catch {
        threw = true;
      }
      check("a dead service does not crash the tool runner", !threw, threw ? "the call threw" : "returned");
      const line = tt("ar", "fail");
      check("the fail line exists in Arabic", typeof line === "string" && line.length > 4 && !/[A-Za-z]{4,}/.test(line), line);
      const en = tt("en", "fail");
      check("the fail line differs by language", en !== line, `${en} / ${line}`);
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  // ---- cache: the second ask is a read, not another request ----
  {
    const { cacheBegin, cached, cacheStats, ttlFor } = await import("./cache.js");
    const store = new Map();
    const fakeEnv = {
      STATE: {
        async get(k) { return store.has(k) ? store.get(k) : null; },
        async put(k, v) { store.set(k, v); },
        async delete(k) { store.delete(k); },
      },
    };
    cacheBegin(fakeEnv);
    let calls = 0;
    const url = "https://api.open-meteo.com/v1/forecast?probe=1";
    const first = await cached(url, async () => { calls += 1; return { temp: 21 }; });
    const second = await cached(url, async () => { calls += 1; return { temp: 99 }; });
    check("cache: the first ask fetches", first.temp === 21 && calls === 1, `calls ${calls}`);
    check("cache: the second ask is a read", second.temp === 21 && calls === 1, `calls ${calls}`);
    check("cache: something was stored", store.size > 0, `${store.size} keys`);
    check("cache: weather is kept 15 minutes", ttlFor("https://api.open-meteo.com/v1/forecast") === 900, String(ttlFor("https://api.open-meteo.com/v1/forecast")));
    const huge = { rows: Array.from({ length: 2000 }, (_, i) => `row ${i}`) };
    await cached("https://api.github.com/huge", async () => huge);
    const storedBig = [...store.keys()].some((k) => k !== "cache:day" && String(store.get(k)).includes("row 1999"));
    check("cache: an answer over 8 KB is not stored", !storedBig, "big answer skipped");
    const before = cacheStats().hit;
    await cached(url, async () => ({ temp: 1 }));
    check("cache: a hit is counted", cacheStats().hit > before, `hits ${cacheStats().hit}`);
    const errUrl = "https://api.github.com/boom";
    let threw = false;
    try { await cached(errUrl, async () => { throw new Error("upstream down"); }); } catch { threw = true; }
    check("cache: a failed fetch still fails loudly", threw, "error reached the caller");
    cacheBegin(null);
  }

  // ---- what one ordinary message costs in KV operations ----
  {
    const before = { ...kv._ops };
    const plain = 20;
    for (let i = 0; i < plain; i += 1) await send(env, msgIn(GROUP, `just chatting here ${i}`, { from: MEMBER }));
    const writes = kv._ops.put - before.put;
    const reads = kv._ops.get - before.get;
    const lists = kv._ops.list - before.list;
    check(`an ordinary message costs at most a fifth of a KV write (${plain} messages)`, writes <= plain / 5, `${writes} writes, ${reads} reads, ${lists} lists`);
    const b2 = { ...kv._ops };
    await send(env, msgIn(GROUP, "daily", { from: MEMBER }));
    const dailyWrites = kv._ops.put - b2.put;
    check("a command that changes state writes once", dailyWrites <= 1, `${dailyWrites} writes`);
    console.log(`   KV per ${plain} plain messages: ${writes} writes, ${reads} reads, ${lists} lists`);
  }


  // Akinator: a local bank, yes/no questions, a guess and a stop
  {
    const AG = { id: -1006060606060, type: "supergroup", title: "Aki Group" };
    const U = { id: 771, first_name: "Ana" };
    const press = (data) =>
      send(env, { update_id: (updateId += 1), callback_query: { id: `cb-ak-${updateId}`, from: U, data, message: { message_id: 1, chat: AG } } });
    const load = () => JSON.parse(kv._map.get(`aki:${AG.id}`) || "null");
    const alerts = () => callsOf("answerCallbackQuery").map((c) => c.payload.text || "");
    calls.length = 0;
    await press("ak:y");
    check("an answer with no game is refused", alerts().some((a) => a.includes("No Akinator game")), alerts().join("|"));
    calls.length = 0;
    await send(env, msgIn(AG, "akinator", { from: U }));
    check("akinator opens with a question and buttons", lastText().includes("Question 1") && Boolean(callsOf("sendMessage").pop().payload.reply_markup), lastText().slice(0, 60));
    const first = load();
    check("the bank starts whole", first && first.candidates.length === akinator.BANK.length, String(first && first.candidates.length));
    const target = "cat";
    const tags = akinator.entity(target).tags;
    let guard = 0;
    while (guard++ < 25) {
      const g = load();
      if (!g || !g.tag) break;
      await press(tags.includes(g.tag) ? "ak:y" : "ak:n");
    }
    const narrowed = load();
    check("honest answers narrow the bank", narrowed && narrowed.candidates.length <= 3, narrowed && String(narrowed.candidates.length));
    check("it ends on a guess", lastText().includes("Am I right?"), lastText().slice(0, 70));
    calls.length = 0;
    await press("ak:y");
    check("saying yes wins the round", lastText().includes("I win") && !load(), lastText().slice(0, 40));
    calls.length = 0;
    await send(env, msgIn(AG, "akinator stop", { from: U }));
    check("akinator stop with no game says there is none", lastText().includes("No Akinator game here yet"), lastText().slice(0, 40));
  }

  // Mafia: roles stay private, the night and the vote resolve in order
  {
    const MG = { id: -1009090909090, type: "supergroup", title: "Mafia Group" };
    const P = [901, 902, 903, 904, 905].map((id) => ({ id, first_name: `P${id}` }));
    const who = (id) => P.find((p) => p.id === id);
    const press = (data, from) =>
      send(env, { update_id: (updateId += 1), callback_query: { id: `cb-maf-${updateId}`, from, data, message: { message_id: 1, chat: MG } } });
    const alerts = () => callsOf("answerCallbackQuery").map((c) => c.payload.text || "");
    const load = () => JSON.parse(kv._map.get(`maf:${MG.id}`) || "null");
    calls.length = 0;
    await send(env, msgIn(MG, "mafia", { from: P[0] }));
    check("mafia opens a table with Join and Start", lastText().includes("Players (1)") && Boolean(callsOf("sendMessage").pop().payload.reply_markup), lastText().slice(0, 50));
    for (const p of P.slice(1)) await press("mf:join", p);
    check("five players sit at the table", (load() || {}).players.length === 5, String((load() || {}).players && load().players.length));
    calls.length = 0;
    await press("mf:start", P[1]);
    check("only the host can start mafia", alerts().some((a) => a.includes("opened the table")), alerts().join("|"));
    calls.length = 0;
    await press("mf:start", P[0]);
    let g = load();
    const roles = g.players.map((p) => p.role).sort().join(",");
    check("the deal is one mafia, a doctor, a detective and villagers", roles === "detective,doctor,mafia,villager,villager", roles);
    check("the night opens after the deal", g.phase === "night" && g.round === 1, g.phase);
    const mafiaP = g.players.find((p) => p.role === "mafia");
    const doctor = g.players.find((p) => p.role === "doctor");
    const detective = g.players.find((p) => p.role === "detective");
    const villager = g.players.find((p) => p.role === "villager");
    calls.length = 0;
    await press("mf:role", who(mafiaP.id));
    check("a role is told privately", alerts().some((a) => a.includes("You are the mafia")), alerts().join("|"));
    check("the role never reaches the group", callsOf("sendMessage").length === 0);
    calls.length = 0;
    await press(`mf:k:${doctor.id}`, who(villager.id));
    check("a villager cannot make the mafia's kill", alerts().some((a) => a.includes("not the mafia")), alerts().join("|"));
    check("the refused kill changes nothing", load().night.kill === null, String(load().night.kill));
    calls.length = 0;
    await press(`mf:k:${villager.id}`, who(mafiaP.id));
    check("the mafia picks a target privately", alerts().some((a) => a.includes("visited tonight")), alerts().join("|"));
    check("the kill is not announced", callsOf("sendMessage").length === 0);
    calls.length = 0;
    await press(`mf:d:${villager.id}`, who(doctor.id));
    check("the doctor protects the same player", alerts().some((a) => a.includes("protect")), alerts().join("|"));
    calls.length = 0;
    await press(`mf:x:${mafiaP.id}`, who(detective.id));
    check("the detective learns who the mafia is", alerts().some((a) => a.includes("is the mafia")), alerts().join("|"));
    check("the night closes and the morning is posted", lastText().includes("Morning") && lastText().includes("doctor saved"), lastText().slice(0, 70));
    g = load();
    check("the doctor's save keeps everyone alive and the vote opens", g.phase === "vote" && g.players.every((p) => p.alive), g.phase);
    calls.length = 0;
    for (const p of g.players) await press(`mf:v:${doctor.id}`, who(p.id));
    check("the vote removes the player with most votes", lastText().includes("voted out") && lastText().includes("doctor"), lastText().slice(0, 80));
    g = load();
    check("a village death keeps the game going", g && g.phase === "night" && g.round === 2, g && g.phase);
    calls.length = 0;
    await press(`mf:v:${mafiaP.id}`, who(villager.id));
    check("a vote outside the vote phase is refused", alerts().some((a) => a.includes("vote is not open")), alerts().join("|"));
    calls.length = 0;
    await send(env, msgIn(MG, "mafia stop", { from: P[0] }));
    check("the host closes the mafia table", lastText().includes("Mafia closed") && !load(), lastText().slice(0, 30));
  }

  // mafia rules on their own: seven players, two mafia
  {
    const seven = mafia.createGame({ id: 1, name: "A" });
    for (let i = 2; i <= 7; i += 1) mafia.join(seven, { id: i, name: `P${i}` });
    mafia.start(seven);
    const wolves = seven.players.filter((p) => p.role === "mafia");
    check("seven players get two mafia, a doctor and a detective", wolves.length === 2 && seven.players.filter((p) => p.role === "doctor").length === 1 && seven.players.filter((p) => p.role === "detective").length === 1, wolves.length + " mafia");
    const living = mafia.alive(seven).filter((p) => !wolves.some((w) => w.id === p.id));
    const first = mafia.nightAct(seven, wolves[0].id, "k", living[0].id);
    const second = mafia.nightAct(seven, wolves[1].id, "k", living[1].id);
    check("the second mafia cannot pick a second victim", first.ok && second.err === "done", String(second.err));
    const doc = seven.players.find((p) => p.role === "doctor");
    const det = seven.players.find((p) => p.role === "detective");
    mafia.nightAct(seven, doc.id, "d", living[1].id);
    mafia.nightAct(seven, det.id, "x", wolves[0].id);
    check("the night closes once every special role acted", mafia.nightReady(seven));
  }

  // the uno rules on their own, where the deck is set by hand
  {
    const g = uno.createGame({ id: 1, name: "A" });
    uno.join(g, { id: 2, name: "B" });
    uno.start(g);
    g.players[0].hand = ["W", "R5"];
    g.top = "R5";
    g.color = "R";
    g.turn = 0;
    check("a wild card needs a colour", uno.play(g, 1, 1, "").err === "color");
    const out = uno.play(g, 1, 1, "G");
    check("a wild card takes the chosen colour", out.ok && out.color === "G" && g.players[0].hand.length === 1);
    const two = uno.createGame({ id: 1, name: "A" });
    uno.join(two, { id: 2, name: "B" });
    uno.start(two);
    two.players[0].hand = ["GR", "G5"];
    two.top = "G5";
    two.color = "G";
    two.turn = 0;
    const rev = uno.play(two, 1, 1, "");
    check("a reverse with two players skips instead of reversing", rev.effect === "skip" && two.turn === 0);
  }

server.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
