// failover/deno-entry.js
// The second host: the same bot, deployed to Deno Deploy, with env.STATE
// pointed at the store both hosts share.
//
// Deploy: see failover/README.md. Secrets are set with `deployctl` or the
// dashboard; nothing here reads a secret from the repo.
//
// Two cron jobs run on this host:
//   bot-sweeps        the Worker's own scheduled() sweeps, but only while this
//                     host is the one Telegram is talking to, so a group never
//                     gets two digests or two reminders;
//   webhook-watchdog  the health probe and the webhook move. It lives here on
//                     purpose: a watchdog on Cloudflare cannot report that
//                     Cloudflare is down.

import worker from "../index.js";
import { makeKv, driverFromEnv } from "./kv.js";
import { buildEnv, makeHandler } from "./server.js";
import { runWatchdog, telegramClient, DEFAULT_WATCHDOG } from "./watchdog.js";

const rawEnv = Deno.env.toObject();
const hostId = rawEnv.HOST_ID || "fallback";
const state = makeKv({ driver: driverFromEnv(rawEnv) });
const env = buildEnv({ base: rawEnv, state, hostId });
const { handle, isActive } = makeHandler({ worker, env, hostId, store: state });

Deno.serve(handle);

const cfg = {
  ...DEFAULT_WATCHDOG,
  primaryBase: rawEnv.PRIMARY_BASE || DEFAULT_WATCHDOG.primaryBase,
  fallbackBase: rawEnv.FALLBACK_BASE || "",
  webhookSecret: rawEnv.TELEGRAM_WEBHOOK_SECRET,
};

const telegram = telegramClient({
  token: rawEnv.TELEGRAM_BOT_TOKEN,
  apiBase: rawEnv.TELEGRAM_API_BASE || "https://api.telegram.org",
});

Deno.cron("bot-sweeps", "* * * * *", async () => {
  if (!(await isActive())) return;
  const ctx = {
    waitUntil(promise) {
      return Promise.resolve(promise).catch(() => {});
    },
    passThroughOnException() {},
  };
  await worker.scheduled({ cron: "* * * * *", scheduledTime: Date.now() }, env, ctx);
});

Deno.cron("webhook-watchdog", "* * * * *", async () => {
  const report = await runWatchdog({
    cfg,
    telegram,
    store: state,
    log: (line) => console.log(line),
  });
  console.log(JSON.stringify({ evt: "watchdog", ...report }));
});
