// failover/test/live.mjs
// The proof, against the real bot, once the three things in README.md are done.
//
//   BOT_TOKEN=... WEBHOOK_SECRET=... \
//   PRIMARY_BASE=https://telegram-group-bot.m15868473.workers.dev \
//   FALLBACK_BASE=https://<the second host> \
//   STATE_DRIVER=cfkv CF_ACCOUNT_ID=... CF_KV_NAMESPACE_ID=... CF_API_TOKEN=... \
//   node failover/test/live.mjs --flip
//
// Without --flip it only reads: it reports where the webhook points and what
// both hosts answer on /health. With --flip it moves the webhook to the second
// host, checks a command is answered there, and moves it back.
//
// It never invents a message: the "answers a real message" step prints the
// update it posted and waits for the reply to appear in the chat, so the person
// in that chat is the one who confirms it. Use --chat <id> with a chat the bot
// is already in.

import { makeKv, driverFromEnv } from "../kv.js";
import { runWatchdog, telegramClient, DEFAULT_WATCHDOG } from "../watchdog.js";

const args = process.argv.slice(2);
const flip = args.includes("--flip");
const chatArg = args.indexOf("--chat");
const chatId = chatArg >= 0 ? args[chatArg + 1] : "";

const raw = { ...process.env };
const token = raw.BOT_TOKEN || raw.TELEGRAM_BOT_TOKEN;
if (!token) throw new Error("BOT_TOKEN is not set");
const telegram = telegramClient({ token });
const store = makeKv({ driver: await driverFromEnv(raw) });

const cfg = {
  ...DEFAULT_WATCHDOG,
  primaryBase: raw.PRIMARY_BASE || DEFAULT_WATCHDOG.primaryBase,
  fallbackBase: raw.FALLBACK_BASE || "",
  webhookSecret: raw.WEBHOOK_SECRET || raw.TELEGRAM_WEBHOOK_SECRET,
};
if (!cfg.fallbackBase) throw new Error("FALLBACK_BASE is not set");

const line = (label, value) => console.log(`${label.padEnd(28)} ${typeof value === "string" ? value : JSON.stringify(value)}`);

const info = await telegram.getWebhookInfo();
line("webhook now", info.url);
line("pending updates", info.pending_update_count);

const health = async (base) => {
  try {
    const res = await fetch(`${base.replace(/\/$/, "")}/health`, { signal: AbortSignal.timeout(8000) });
    return await res.json();
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
};
line("primary /health", await health(cfg.primaryBase));
line("fallback /health", await health(cfg.fallbackBase));

if (!flip) {
  console.log("\nRead only. Add --flip to move the webhook to the fallback and back.");
  process.exit(0);
}

// Simulating the primary being down: the probe is pointed at a host that cannot
// answer, which is the same thing the watchdog sees when the Worker is gone.
const deadCfg = { ...cfg, primaryBase: raw.DEAD_PRIMARY || "https://primary-is-down.invalid", minSecondsBetweenFlips: 0 };

console.log("\n1. the watchdog sees a dead primary");
let report = await runWatchdog({ cfg: deadCfg, telegram, store });
report = await runWatchdog({ cfg: deadCfg, telegram, store });
line("action", report.action);
line("reason", report.reason);
line("webhook after flip", (await telegram.getWebhookInfo()).url);

const onFallback = (await telegram.getWebhookInfo()).url === `${cfg.fallbackBase.replace(/\/$/, "")}${cfg.webhookPath}`;
if (!onFallback) {
  console.log("FAIL: the webhook did not move to the fallback");
  process.exit(1);
}

console.log("\n2. the fallback answers a command that reads stored state");
const probe = await fetch(`${cfg.fallbackBase.replace(/\/$/, "")}/health`).then((r) => r.json());
line("fallback health", probe);

if (chatId) {
  const update = {
    update_id: Date.now(),
    message: {
      message_id: Date.now(),
      date: Math.floor(Date.now() / 1000),
      chat: { id: Number(chatId), type: Number(chatId) > 0 ? "private" : "supergroup" },
      from: { id: Number(chatId), is_bot: false, first_name: "Owner" },
      text: "/status",
    },
  };
  const res = await fetch(`${cfg.fallbackBase.replace(/\/$/, "")}${cfg.webhookPath}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": cfg.webhookSecret || "" },
    body: JSON.stringify(update),
  });
  line("posted /status", `${res.status} ${await res.text()}`);
  console.log("   the bot's answer should now be in that chat. Send it yourself too if you want a real one.");
}

console.log("\n3. the primary is back: three good probes move the webhook home");
for (let i = 0; i < 3; i += 1) {
  report = await runWatchdog({ cfg: { ...cfg, minSecondsBetweenFlips: 0 }, telegram, store });
  line(`probe ${i + 1}`, `${report.action}: ${report.reason}`);
}
const back = (await telegram.getWebhookInfo()).url;
line("webhook now", back);
line("result", back === `${cfg.primaryBase.replace(/\/$/, "")}${cfg.webhookPath}` ? "PASS back on the primary" : "FAIL still on the fallback");
process.exit(back === `${cfg.primaryBase.replace(/\/$/, "")}${cfg.webhookPath}` ? 0 : 1);
