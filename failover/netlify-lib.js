// failover/netlify-lib.js
// Glue for the Netlify host: the same Worker handler, env.STATE over the
// Cloudflare KV namespace both hosts share, and the tick that runs the
// watchdog and the sweeps once a minute.
//
// Netlify's synchronous functions are cut off at 10 seconds (26 at most), and
// a model reply can take longer than that, so the webhook answers Telegram
// immediately and hands the update to a background function, which has fifteen
// minutes.

import worker from "../index.js";
import { makeKv, driverFromEnv } from "./kv.js";
import { buildEnv } from "./server.js";
import { runWatchdog, telegramClient, DEFAULT_WATCHDOG } from "./watchdog.js";

let cached = null;

export async function botEnv() {
  if (cached) return cached;
  const raw = { ...process.env };
  const state = makeKv({ driver: await driverFromEnv(raw) });
  const env = buildEnv({ base: raw, state, hostId: "fallback" });
  cached = { env, state, raw };
  return cached;
}

// Feed one Telegram update through the real handler.
export async function runUpdate(body) {
  // Only the host Telegram is talking to may answer. Anything else refuses, so
  // the delivery is retried instead of being answered twice or dropped.
  if (!(await isActiveHost())) return new Response("not active", { status: 503 });
  const { env } = await botEnv();
  const pending = [];
  const ctx = {
    waitUntil(promise) {
      pending.push(Promise.resolve(promise).catch(() => {}));
    },
    passThroughOnException() {},
  };
  const request = new Request("https://fallback.internal/telegram/webhook", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-telegram-bot-api-secret-token": String(env.TELEGRAM_WEBHOOK_SECRET || ""),
    },
    body,
  });
  const response = await worker.fetch(request, env, ctx);
  let rounds = 0;
  while (pending.length && rounds < 40) {
    rounds += 1;
    await Promise.allSettled(pending.slice());
  }
  return response;
}

export async function runSweeps() {
  const { env } = await botEnv();
  const ctx = {
    waitUntil(promise) {
      return Promise.resolve(promise).catch(() => {});
    },
    passThroughOnException() {},
  };
  await worker.scheduled({ cron: "* * * * *", scheduledTime: Date.now() }, env, ctx);
}

export async function isActiveHost() {
  const { state } = await botEnv();
  try {
    return (await state.get("wd:active")) === "fallback";
  } catch {
    return false;
  }
}

// One tick a minute: move the webhook if the primary is gone, and run the
// bot's own sweeps only while this host is the one Telegram talks to.
export async function tick() {
  const { env, state, raw } = await botEnv();
  const cfg = {
    ...DEFAULT_WATCHDOG,
    primaryBase: raw.PRIMARY_BASE || DEFAULT_WATCHDOG.primaryBase,
    fallbackBase: raw.FALLBACK_BASE || raw.URL || "",
    webhookSecret: raw.TELEGRAM_WEBHOOK_SECRET,
  };
  const report = await runWatchdog({
    cfg,
    telegram: telegramClient({ token: raw.TELEGRAM_BOT_TOKEN }),
    store: state,
    log: (line) => console.log(line),
  });
  let swept = false;
  if (report.action === "to-fallback" || (await isActiveHost())) {
    try {
      await runSweeps();
      swept = true;
    } catch (err) {
      console.error("sweeps failed", err && err.message);
    }
  }
  return { report, swept };
}
