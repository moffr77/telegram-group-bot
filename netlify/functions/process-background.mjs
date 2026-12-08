// The real work, with a fifteen minute budget instead of ten seconds.

import { runUpdate } from "../../failover/netlify-lib.js";

export default async (request) => {
  const secret = String(process.env.TELEGRAM_WEBHOOK_SECRET || "");
  if (secret && request.headers.get("x-internal-token") !== secret) {
    return new Response("forbidden", { status: 403 });
  }
  const body = await request.text();
  try {
    await runUpdate(body);
  } catch (err) {
    console.error("update failed", err && err.stack ? err.stack : err);
  }
  return new Response("done", { status: 200 });
};
