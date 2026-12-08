// failover/watchdog-cron.mjs
// The watchdog on its own, for a host that only runs the probe: a Deno Deploy
// cron-only app, a scheduled GitHub Action, a Raspberry Pi, a laptop.
//
//   STATE_DRIVER=file STATE_DIR=/tmp/bot-state \
//   PRIMARY_BASE=https://telegram-group-bot.m15868473.workers.dev \
//   FALLBACK_BASE=https://<fallback-host> \
//   TELEGRAM_BOT_TOKEN=... TELEGRAM_WEBHOOK_SECRET=... \
//   node failover/watchdog-cron.mjs
//
// It prints one JSON line per run and exits 0 whether or not it moved the
// webhook, so a scheduler sees a failed run only when the check itself broke.

import { makeKv, driverFromEnv } from "./kv.js";
import { runWatchdog, telegramClient, DEFAULT_WATCHDOG } from "./watchdog.js";

const rawEnv = { ...process.env };
const state = makeKv({ driver: await driverFromEnv(rawEnv) });
const cfg = {
  ...DEFAULT_WATCHDOG,
  primaryBase: rawEnv.PRIMARY_BASE || DEFAULT_WATCHDOG.primaryBase,
  fallbackBase: rawEnv.FALLBACK_BASE || "",
  webhookSecret: rawEnv.TELEGRAM_WEBHOOK_SECRET,
};

const report = await runWatchdog({
  cfg,
  telegram: telegramClient({
    token: rawEnv.TELEGRAM_BOT_TOKEN,
    apiBase: rawEnv.TELEGRAM_API_BASE || "https://api.telegram.org",
  }),
  store: state,
  log: (line) => console.error(line),
});
console.log(JSON.stringify(report));
