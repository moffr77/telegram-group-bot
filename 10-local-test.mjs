// test/local.mjs
// Local check: runs the Worker's fetch handler against a mock Telegram API and
// the real free providers. No bot token needed.
//
//   node local-test.mjs            # full run, hits the live providers
//   node local-test.mjs --offline  # only the failure path, no live calls

import http from "node:http";
import worker from "../index.js";

const OFFLINE = process.argv.includes("--offline");
const calls = [];

function startMockTelegram() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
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
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, result: { message_id: calls.length, chat: { id: payload.chat_id } } }));
      });
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

function makeCtx() {
  const pending = [];
  return { ctx: { waitUntil: (p) => pending.push(p) }, pending };
}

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

function textOf(entry) {
  return (entry && entry.payload && entry.payload.text) || "";
}

const results = [];
function check(name, condition, detail = "") {
  results.push({ name, ok: Boolean(condition), detail });
  console.log(`${condition ? "PASS" : "FAIL"}  ${name}${detail ? `  -> ${detail}` : ""}`);
}

const server = await startMockTelegram();
const port = server.address().port;
const env = {
  TELEGRAM_BOT_TOKEN: "TEST:TOKEN",
  TELEGRAM_API_BASE: `http://127.0.0.1:${port}`,
  MAX_HISTORY_MESSAGES: "8",
  SHOW_DIAGNOSTICS: "1",
};

let updateId = 1000;
const baseMessage = (text) => ({
  update_id: (updateId += 1),
  message: {
    message_id: updateId,
    date: Math.floor(Date.now() / 1000),
    chat: { id: 424242, type: "private" },
    from: { id: 424242, first_name: "Test" },
    text,
  },
});

// 1. Health endpoint
{
  const res = await worker.fetch(new Request("https://example.workers.dev/health"), env, makeCtx().ctx);
  const body = await res.json();
  check("GET /health answers", res.status === 200 && body.ok === true, JSON.stringify(body.models));
}

// 2. Webhook rejects a wrong secret when one is configured
{
  const guarded = { ...env, TELEGRAM_WEBHOOK_SECRET: "s3cret" };
  const res = await worker.fetch(
    new Request("https://example.workers.dev/telegram/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(baseMessage("hi")),
    }),
    guarded,
    makeCtx().ctx
  );
  check("webhook rejects wrong secret token", res.status === 403, `status ${res.status}`);
}

// 3. /start replies with help
{
  calls.length = 0;
  await send(env, baseMessage("/start"));
  const sent = calls.filter((c) => c.method === "sendMessage");
  check("/start sends help text", sent.length === 1 && textOf(sent[0]).includes("/model"), textOf(sent[0]).slice(0, 40));
}

// 4. /model shows the model keyboard
{
  calls.length = 0;
  await send(env, baseMessage("/model"));
  const sent = calls.filter((c) => c.method === "sendMessage");
  const keyboard = sent[0] && sent[0].payload.reply_markup && sent[0].payload.reply_markup.inline_keyboard;
  check("/model sends an inline keyboard", Array.isArray(keyboard) && keyboard.length >= 3, `${keyboard ? keyboard.length : 0} rows`);
}

// 5. Callback sets the model
{
  calls.length = 0;
  await send(env, {
    update_id: (updateId += 1),
    callback_query: {
      id: "cb1",
      data: "model:pollinations",
      message: { message_id: 7, chat: { id: 424242, type: "private" } },
    },
  });
  const answered = calls.some((c) => c.method === "answerCallbackQuery");
  const edited = calls.find((c) => c.method === "editMessageText");
  check("model callback is acknowledged and confirmed", answered && Boolean(edited), textOf(edited).slice(0, 50));
}

// 6. A duplicate update is ignored
{
  calls.length = 0;
  const dup = baseMessage("/help");
  await send(env, dup);
  const first = calls.length;
  await send(env, dup);
  check("duplicate update_id is ignored", first > 0 && calls.length === first, `${first} then ${calls.length}`);
}

// 7. A real question gets a real answer (live providers)
if (!OFFLINE) {
  calls.length = 0;
  const started = Date.now();
  await send(env, baseMessage("اكتب جملة واحدة بس عن القاهرة"));
  const elapsed = Date.now() - started;
  const sent = calls.filter((c) => c.method === "sendMessage");
  const answer = textOf(sent[sent.length - 1]);
  const looksArabic = /[\u0600-\u06FF]/.test(answer);
  check("live answer arrives in Arabic", sent.length > 0 && looksArabic && answer.length > 10, `${elapsed}ms: ${answer.slice(0, 80).replace(/\n/g, " ")}`);
  check("typing action was sent", calls.some((c) => c.method === "sendChatAction"));
}

// 8. Every provider down produces a clear Arabic error, not silence
{
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.includes("127.0.0.1")) return realFetch(input, init);
    return new Response(JSON.stringify({ error: { message: "service unavailable" } }), {
      status: 503,
      headers: { "content-type": "application/json" },
    });
  };
  try {
    calls.length = 0;
    await send(env, baseMessage("سؤال وأنا مش متصل"));
    const sent = calls.filter((c) => c.method === "sendMessage");
    const answer = textOf(sent[sent.length - 1]);
    check("all providers down -> clear Arabic error", answer.includes("مشغولة") && answer.includes("pollinations"), answer.slice(0, 90).replace(/\n/g, " "));
  } finally {
    globalThis.fetch = realFetch;
  }
}

// 9. Non-text message gets a short hint
{
  calls.length = 0;
  await send(env, {
    update_id: (updateId += 1),
    message: { message_id: 9, chat: { id: 424242, type: "private" }, photo: [{ file_id: "x" }] },
  });
  const sent = calls.filter((c) => c.method === "sendMessage");
  check("photo without text gets a hint", sent.length === 1 && textOf(sent[0]).includes("النص"));
}

server.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
