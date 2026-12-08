// GET /health — what the watchdog probes.

import { botEnv, isActiveHost } from "../../failover/netlify-lib.js";

export const config = { path: "/health" };

export default async () => {
  const { env } = await botEnv();
  const active = await isActiveHost();
  return new Response(
    JSON.stringify({
      ok: true,
      service: "telegram-group-bot",
      host: "fallback",
      active,
      state: env.STATE ? "remote" : "memory",
      token_configured: Boolean(env.TELEGRAM_BOT_TOKEN),
      webhook_secret: Boolean(env.TELEGRAM_WEBHOOK_SECRET),
    }),
    { status: 200, headers: { "content-type": "application/json; charset=utf-8" } }
  );
};
