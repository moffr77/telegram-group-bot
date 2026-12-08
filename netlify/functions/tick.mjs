// Once a minute: move the webhook if the primary is gone, then run the bot's
// own sweeps only while this host is the one Telegram talks to.
//
// One function instead of two because Netlify's free plan counts invocations:
// two jobs a minute would be 86k of the 125k monthly allowance before a single
// message is answered.

import { tick } from "../../failover/netlify-lib.js";

export const config = { schedule: "* * * * *" };

export default async () => {
  try {
    const out = await tick();
    console.log(JSON.stringify({ evt: "tick", action: out.report.action, reason: out.report.reason, swept: out.swept }));
    return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
  } catch (err) {
    console.error("tick failed", err && err.stack ? err.stack : err);
    return new Response(JSON.stringify({ ok: false, error: String(err && err.message) }), { status: 500 });
  }
};
