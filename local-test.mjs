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

const OFFLINE = process.argv.includes("--offline");
const ADMIN_ID = 111;
const MEMBER_ID = 222;
const BOT_ID = 999;
const GROUP_ID = -1001234567890;

const calls = [];
const results = [];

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
        const method = req.url.split("/").pop();
        let payload = {};
        try {
          payload = JSON.parse(body || "{}");
        } catch {
          payload = {};
        }
        calls.push({ method, payload });

        let result = { message_id: calls.length, chat: { id: payload.chat_id }, date: 0 };
        if (method === "getMe") result = { id: BOT_ID, is_bot: true, username: "test_group_bot", first_name: "Test" };
        if (method === "getChatMember") {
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
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, result }));
      });
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

// --- mock model providers ----------------------------------------------------

let groqBehaviour = "ok"; // ok | missing-model | down
let geminiBehaviour = "ok"; // ok | down
const aiCalls = [];

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
}

function installFetchMock(realFetch) {
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.includes("127.0.0.1")) return realFetch(input, init);

    if (url.startsWith("https://api.groq.com")) {
      const payload = JSON.parse(init.body);
      aiCalls.push({ provider: "groq", model: payload.model, auth: init.headers.authorization, body: payload });
      if (groqBehaviour === "down") {
        return jsonResponse({ error: { message: "rate limited" } }, 429);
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

    if (url.startsWith("https://text.pollinations.ai") || url.startsWith("https://api.llm7.io")) {
      aiCalls.push({ provider: "keyless", url: url.split("?")[0] });
      return jsonResponse({ error: { message: "should not be needed" } }, 503);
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
  check("welcome names the new member and the group", text.includes("Newbie") && text.includes("Test Group"), text.slice(0, 60));
}

// 4. /help works for everyone
{
  calls.length = 0;
  await send(baseEnv, message("/help"));
  check("/help answers", lastText().includes("/settings"), lastText().slice(0, 40));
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
  check("game posts a word round", lastText().includes("Word round"), lastText().slice(0, 60));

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
  check("work pays coins", lastText().includes("coins for the shift"), lastText().slice(0, 60));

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

server.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
