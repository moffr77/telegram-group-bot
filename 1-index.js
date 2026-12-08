// index.js
// Telegram bot on free, keyless inference routes. Runs as a Cloudflare Worker
// behind the Telegram webhook: no polling, no server to keep alive.
//
// Required secret: TELEGRAM_BOT_TOKEN (from @BotFather).
// Everything else is optional. No AI provider key is needed.

import {
  availableModels,
  describeAttempts,
  findModel,
  runChat,
  AllProvidersFailed,
} from "./providers.js";
import {
  TelegramError,
  api,
  answerCallbackQuery,
  editMessageText,
  sendChatAction,
  sendMessage,
} from "./telegram.js";
import { appendHistory, getChat, markOnce, resetHistory, setChat } from "./state.js";

const SYSTEM_PROMPT = [
  "انت مساعد ذكي شغال جوه بوت تيليجرام.",
  "رد بنفس لغة المستخدم: لو كتب بالعربي رد بعربي بسيط ومصري، ولو كتب بإنجليزي رد بالإنجليزي.",
  "خليك مختصر ومركز. متستخدمش Markdown كتير (نجوم ولا مربعات) لأن الرد بيوصل كنص عادي.",
  "لو السؤال محتاج معلومة حديثة متأكدش إنك عارفها؛ قول إن معلوماتك ممكن تكون قديمة.",
].join(" ");

const HELP_TEXT = [
  "أنا بوت بيجاوب على أسئلتك بنماذج مفتوحة المصدر، من غير أي مفتاح API.",
  "",
  "ابعتلي أي سؤال عادي وأنا أرد.",
  "",
  "الأوامر:",
  "/model — تختار الموديل",
  "/reset — يمسح سياق المحادثة",
  "/about — المسارات المجانية اللي بشتغل عليها",
  "/help — الرسالة دي",
].join("\n");

const inFlight = new Set();

function html(body, status = 200) {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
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
        service: "telegram-free-ai-bot",
        token_configured: Boolean(env.TELEGRAM_BOT_TOKEN),
        webhook_secret: Boolean(env.TELEGRAM_WEBHOOK_SECRET),
        state: env.STATE ? "kv" : "memory",
        models: availableModels(env).map((m) => m.id),
      });
    }

    if (request.method === "POST" && url.pathname === "/telegram/webhook") {
      if (env.TELEGRAM_WEBHOOK_SECRET) {
        const got = request.headers.get("x-telegram-bot-api-secret-token");
        if (got !== env.TELEGRAM_WEBHOOK_SECRET) {
          return html("forbidden", 403);
        }
      }

      let update;
      try {
        update = await request.json();
      } catch {
        return html("bad request", 400);
      }

      // Answer Telegram immediately and do the slow model call afterwards, so a
      // slow provider never looks like a failed delivery and never triggers a
      // webhook retry storm.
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
  if (update && update.callback_query) {
    await handleCallback(update.callback_query, env);
    return;
  }
  const message = update && update.message;
  if (!message || !message.chat) return;

  const chatId = message.chat.id;
  const text = typeof message.text === "string" ? message.text.trim() : "";

  if (!text) {
    await sendMessage(env, chatId, "أنا بفهم النص بس دلوقتي. اكتب سؤالك وأنا أرد.", {
      reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
    });
    return;
  }

  const firstSeen = await markOnce(env, `u:${update.update_id}`);
  if (!firstSeen) return;

  if (text.startsWith("/")) {
    await handleCommand(text, message, env);
    return;
  }

  await answerQuestion(text, message, env);
}

async function handleCommand(text, message, env) {
  const chatId = message.chat.id;
  const command = text.split(/[\s@]/)[0].toLowerCase();
  const replyTo = { reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true } };

  if (command === "/start") {
    await sendMessage(env, chatId, `أهلاً 👋\n\n${HELP_TEXT}`, replyTo);
    return;
  }

  if (command === "/help" || command === "/?" || command === "/مساعدة") {
    await sendMessage(env, chatId, HELP_TEXT, replyTo);
    return;
  }

  if (command === "/about" || command === "/info") {
    await sendMessage(env, chatId, aboutText(env), replyTo);
    return;
  }

  if (command === "/reset" || command === "/new" || command === "/جديد") {
    await resetHistory(env, chatId);
    await sendMessage(env, chatId, "مسحت سياق المحادثة. نبدأ من جديد.", replyTo);
    return;
  }

  if (command === "/model" || command === "/models" || command === "/موديل") {
    await sendModelMenu(env, chatId, message.message_id);
    return;
  }

  await sendMessage(env, chatId, "الأمر ده مش موجود. اكتب /help تشوف اللي أقدر أعمله.", replyTo);
}

function aboutText(env) {
  const lines = ["بشتغل على مسارات مجانية، من غير أي مفتاح API:", ""];
  const models = availableModels(env).filter((m) => m.id !== "auto");
  models.forEach((m, i) => {
    lines.push(`${i + 1}) ${m.label}`);
    if (m.note) lines.push(`   ${m.note}`);
  });
  lines.push(
    "",
    "دي خدمات مجانية بتاعة ناس تانية، فممكن تتأخر أو ترفض أو تغيّر الموديل في أي وقت. البوت بيجرب اللي بعدها لو واحد وقع، ولو كله وقع بيقولك بصراحة بدل ما يسكت.",
    "",
    `التخزين: ${env.STATE ? "KV (السياق بيفضل محفوظ)" : "ذاكرة مؤقتة (السياق ممكن يضيع لو الـ Worker أعاد التشغيل)"}.`
  );
  return lines.join("\n");
}

async function sendModelMenu(env, chatId, replyToMessageId) {
  const state = await getChat(env, chatId);
  const models = availableModels(env);
  const rows = models.map((m) => [
    {
      text: `${m.id === state.model ? "✅ " : ""}${m.label}`,
      callback_data: `model:${m.id}`,
    },
  ]);
  await sendMessage(env, chatId, "اختار الموديل اللي تحبه:", {
    ...(replyToMessageId
      ? { reply_parameters: { message_id: replyToMessageId, allow_sending_without_reply: true } }
      : {}),
    reply_markup: { inline_keyboard: rows },
  });
}

async function handleCallback(query, env) {
  const data = query && query.data ? query.data : "";
  const chatId = query && query.message ? query.message.chat.id : null;
  const messageId = query && query.message ? query.message.message_id : null;

  if (!data.startsWith("model:") || !chatId) {
    await answerCallbackQuery(env, query.id);
    return;
  }

  const id = data.slice("model:".length);
  const model = findModel(id);
  const state = await getChat(env, chatId);
  await setChat(env, chatId, { ...state, model: model.id });

  await answerCallbackQuery(env, query.id, `تم: ${model.label}`);
  if (messageId) {
    await editMessageText(
      env,
      chatId,
      messageId,
      `الموديل الحالي: ${model.label}\n${model.note || ""}\n\nابعت سؤالك.`
    ).catch(() => {});
  }
}

async function answerQuestion(text, message, env) {
  const chatId = message.chat.id;

  if (inFlight.has(chatId)) {
    await sendMessage(env, chatId, "لسه بجاوب على سؤالك اللي قبله، استنى ثانية.", {
      reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
    });
    return;
  }
  inFlight.add(chatId);

  const replyTo = { reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true } };

  try {
    const state = await getChat(env, chatId);
    const maxHistory = Number(env.MAX_HISTORY_MESSAGES) || 8;
    const modelId = state.model || env.DEFAULT_MODEL || "auto";

    const messages = [
      { role: "system", content: SYSTEM_PROMPT },
      ...state.history.slice(-maxHistory),
      { role: "user", content: text.slice(0, 6000) },
    ];

    await sendChatAction(env, chatId, "typing");

    let answer;
    try {
      answer = await runChat(env, { modelId, messages, maxTokens: 900 });
    } catch (err) {
      if (err instanceof AllProvidersFailed) {
        const diagnostics = env.SHOW_DIAGNOSTICS === "1" ? `\n\n${describeAttempts(err.attempts)}` : "";
        await sendMessage(
          env,
          chatId,
          `كل المسارات المجانية مشغولة دلوقتي أو رفضت الطلب. جرّب تاني بعد دقيقة.${diagnostics}`,
          replyTo
        );
        return;
      }
      throw err;
    }

    await appendHistory(
      env,
      chatId,
      [
        { role: "user", content: text.slice(0, 6000) },
        { role: "assistant", content: answer.text },
      ],
      maxHistory
    );

    await sendMessage(env, chatId, answer.text, replyTo);
  } catch (err) {
    console.error("answerQuestion failed", err && err.stack ? err.stack : err);
    const isConfig = err instanceof TelegramError && err.method === "config";
    await sendMessage(
      env,
      chatId,
      isConfig
        ? "الإعداد ناقص: توكن البوت مش متسجل على الـ Worker. صاحبه لازم يعمل wrangler secret put TELEGRAM_BOT_TOKEN."
        : "حصل خطأ غير متوقع وأنا بجهز الرد. جرّب تاني بعد لحظة."
    ).catch(() => {});
  } finally {
    inFlight.delete(chatId);
  }
}
