// Once a minute: move the webhook if the primary is gone, then run the bot's
// own sweeps only while this host is the one Telegram talks to.
//
// One function instead of two because Netlify's free plan counts invocations:
// two jobs a minute would be 86k of the 125k monthly allowance before a single
// message is answered.

import { tick } from "../../failover/netlify-lib.js";

// The schedule is OFF on purpose: the watchdog moves to a GitHub Actions
// workflow, and until the fallback is proven to answer, nothing may move the
// webhook. The function stays deployed but is never invoked on a timer.
export const config = {};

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
