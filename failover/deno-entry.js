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
const state = makeKv({ driver: await driverFromEnv(rawEnv) });
const env = buildEnv({ base: rawEnv, state, hostId });
const { handle, isActive } = makeHandler({ worker, env, hostId, store: state });

Deno.serve({ port: Number(rawEnv.PORT) || 8000, hostname: rawEnv.HOST || "0.0.0.0" }, handle);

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

function cron(name, spec, fn) {
  // Deno Deploy runs these; a plain `deno run` needs --unstable-cron. If the
  // runtime has no cron at all the server still has to come up.
  try {
    Deno.cron(name, spec, fn);
  } catch (err) {
    console.error(`cron ${name} not available on this runtime: ${err && err.message}`);
  }
}

cron("bot-sweeps", "* * * * *", async () => {
  if (!(await isActive())) return;
  const ctx = {
    waitUntil(promise) {
      return Promise.resolve(promise).catch(() => {});
    },
    passThroughOnException() {},
  };
  await worker.scheduled({ cron: "* * * * *", scheduledTime: Date.now() }, env, ctx);
});

cron("webhook-watchdog", "* * * * *", async () => {
  if (!cfg.fallbackBase) return;
  const report = await runWatchdog({
    cfg,
    telegram,
    store: state,
    log: (line) => console.log(line),
  });
  console.log(JSON.stringify({ evt: "watchdog", ...report }));
});
