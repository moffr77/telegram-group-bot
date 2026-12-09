// POST /telegram/webhook
// Answers Telegram at once and hands the update to a background function, so a
// slow model reply can never run into the synchronous function's time limit.

import { botEnv, isActiveHost } from "../../failover/netlify-lib.js";

export const config = { path: "/telegram/webhook" };

export default async (request) => {
  const { env, raw } = await botEnv();
  const secret = String(env.TELEGRAM_WEBHOOK_SECRET || "");
  if (secret && request.headers.get("x-telegram-bot-api-secret-token") !== secret) {
    return new Response("forbidden", { status: 403 });
  }
  // Refuse before the handoff when this host is not the one Telegram talks to:
  // a 200 here would tell Telegram the update was taken.
  if (!(await isActiveHost())) return new Response("not active", { status: 503 });
  const body = await request.text();
  const base = raw.URL || raw.DEPLOY_PRIME_URL || "";
  const target = `${base.replace(/\/$/, "")}/.netlify/functions/process-background`;
  try {
    const res = await fetch(target, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-token": secret },
      body,
    });
    if (!res.ok) throw new Error(`background answered ${res.status}`);
  } catch (err) {
    // Telegram should retry rather than lose the update.
    console.error("handoff failed", err && err.message);
    return new Response("handoff failed", { status: 502 });
  }
  return new Response("ok", { status: 200 });
};
