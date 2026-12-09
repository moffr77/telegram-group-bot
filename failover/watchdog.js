// failover/watchdog.js
// The piece that decides which host Telegram should talk to, and moves the
// webhook when the answer changes.
//
// It is deliberately small and dependency free so it can run anywhere that is
// not Cloudflare: a Deno Deploy cron, a scheduled GitHub Action, or a laptop
// during a test.
//
// Rules, in order of importance:
//   1. Never point the webhook at a host that just failed its health check.
//   2. Move off the primary only after `failAfter` probes in a row fail, and
//      only when the fallback answers its own health check.
//   3. Move back only after `recoverAfter` good probes in a row, so a flapping
//      primary does not drag the bot back and forth.
//   4. Respect a cooldown between flips, and always verify the change by
//      reading getWebhookInfo back.
//
// Telegram delivers an update to exactly one webhook URL, so a switch cannot
// make two hosts answer the same message. What it can do is lose an update if
// the webhook points at a dead host, which is why the probe has to be the only
// thing that decides.

export const DEFAULT_WATCHDOG = {
  primaryBase: "https://telegram-group-bot.m15868473.workers.dev",
  fallbackBase: "",
  webhookPath: "/telegram/webhook",
  failAfter: 2,
  recoverAfter: 3,
  minSecondsBetweenFlips: 150,
  probeTimeoutMs: 8000,
  // Telegram resets allowed_updates to every type when setWebhook omits it, so
  // the list the bot was installed with is kept and sent on every flip.
  allowedUpdates: ["message", "callback_query", "my_chat_member", "chat_member"],
};

export function initialState() {
  return { active: "primary", failures: 0, successes: 0, lastFlipAt: 0, flips: 0, lastReason: "" };
}

// Pure: no network, no clock. Given what the probes saw, say what to do.
export function decide({ state, primaryHealthy, fallbackHealthy, now, cfg }) {
  const s = { ...initialState(), ...state };
  const cooldownOver = now - (s.lastFlipAt || 0) >= cfg.minSecondsBetweenFlips * 1000;

  if (s.active !== "fallback") {
    if (primaryHealthy) {
      s.failures = 0;
      s.lastReason = "primary healthy";
      return { state: s, action: "none", reason: s.lastReason };
    }
    s.failures = (s.failures || 0) + 1;
    if (s.failures < cfg.failAfter) {
      s.lastReason = `primary failed ${s.failures}/${cfg.failAfter}`;
      return { state: s, action: "none", reason: s.lastReason };
    }
    if (!fallbackHealthy) {
      s.lastReason = "primary down and the fallback is not answering either";
      return { state: s, action: "alarm", reason: s.lastReason };
    }
    if (!cooldownOver) {
      s.lastReason = "primary down, waiting out the cooldown";
      return { state: s, action: "none", reason: s.lastReason };
    }
    s.active = "fallback";
    s.failures = 0;
    s.successes = 0;
    s.lastFlipAt = now;
    s.flips = (s.flips || 0) + 1;
    s.lastReason = "primary down, moved to the fallback";
    return { state: s, action: "to-fallback", reason: s.lastReason };
  }

  // The fallback is serving. Stay there until the primary is steady again.
  if (!fallbackHealthy && !primaryHealthy) {
    s.lastReason = "both hosts are failing";
    return { state: s, action: "alarm", reason: s.lastReason };
  }
  if (primaryHealthy) {
    s.successes = (s.successes || 0) + 1;
    if (s.successes < cfg.recoverAfter) {
      s.lastReason = `primary healthy again ${s.successes}/${cfg.recoverAfter}`;
      return { state: s, action: "none", reason: s.lastReason };
    }
    if (!cooldownOver) {
      s.lastReason = "primary healthy, waiting out the cooldown";
      return { state: s, action: "none", reason: s.lastReason };
    }
    s.active = "primary";
    s.successes = 0;
    s.failures = 0;
    s.lastFlipAt = now;
    s.flips = (s.flips || 0) + 1;
    s.lastReason = "primary recovered, moved back";
    return { state: s, action: "to-primary", reason: s.lastReason };
  }
  s.successes = 0;
  s.lastReason = "still on the fallback";
  return { state: s, action: "none", reason: s.lastReason };
}

export async function probeHealth(base, timeoutMs = DEFAULT_WATCHDOG.probeTimeoutMs) {
  if (!base) return { ok: false, detail: "no url" };
  const url = `${base.replace(/\/$/, "")}/health`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { "cache-control": "no-store" } });
    const text = await res.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    if (res.status !== 200 || !body || body.ok !== true) {
      return { ok: false, detail: `status ${res.status} ${text.slice(0, 120)}` };
    }
    return { ok: true, detail: body };
  } catch (err) {
    return { ok: false, detail: String((err && err.message) || err).slice(0, 160) };
  }
}

// --- Telegram webhook calls --------------------------------------------------

export function telegramClient({ token, apiBase = "https://api.telegram.org" }) {
  const call = async (method, payload) => {
    const res = await fetch(`${apiBase}/bot${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload || {}),
    });
    const text = await res.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (!res.ok || !body || body.ok === false) throw new Error(`telegram ${method}: ${res.status} ${text.slice(0, 200)}`);
    return body.result;
  };
  return {
    getWebhookInfo: () => call("getWebhookInfo", {}),
    setWebhook: (url, { secret, allowedUpdates, dropPending = false } = {}) =>
      call("setWebhook", {
        url,
        ...(secret ? { secret_token: secret } : {}),
        ...(allowedUpdates ? { allowed_updates: allowedUpdates } : {}),
        drop_pending_updates: Boolean(dropPending),
      }),
    deleteWebhook: (dropPending = false) => call("deleteWebhook", { drop_pending_updates: Boolean(dropPending) }),
  };
}

// --- the runner --------------------------------------------------------------

// store: the bot's KV (shared, so the active host can be read from either
// side). Every read and write is guarded: if the store is unhappy the watchdog
// still does its one job, which is moving the webhook.
export async function runWatchdog({ cfg, telegram, store, localState, log = () => {}, now = Date.now }) {
  const config = { ...DEFAULT_WATCHDOG, ...cfg };
  const report = { at: new Date(now()).toISOString(), primary: null, fallback: null, action: "none", reason: "", repair: null, webhook: null, ok: true };
  // The last webhook url that was seen in place, so a setWebhook that leaves
  // Telegram with nothing can be undone in the same run.
  let lastGoodUrl = "";

  // A setWebhook is never sent blind. The target has to answer a healthy probe
  // in this run, because Telegram clears the stored webhook when a setWebhook is
  // refused (an unresolvable host does it), and the url is read back afterwards
  // so an empty webhook is restored before the tick returns.
  const putWebhook = async (url, base) => {
    if (!url) throw new Error("refusing to set an empty webhook url");
    const probe = await probeHealth(base, config.probeTimeoutMs);
    if (!probe.ok) throw new Error(`refusing to point the webhook at an unhealthy host: ${base} (${probe.detail})`);
    const before = await telegram.getWebhookInfo().catch(() => null);
    if (before && before.url) lastGoodUrl = before.url;
    await telegram.setWebhook(url, { secret: config.webhookSecret, allowedUpdates: config.allowedUpdates });
    const info = await telegram.getWebhookInfo();
    if (!info || !info.url) {
      if (lastGoodUrl && lastGoodUrl !== url) {
        await telegram
          .setWebhook(lastGoodUrl, { secret: config.webhookSecret, allowedUpdates: config.allowedUpdates })
          .catch(() => {});
      }
      throw new Error(`webhook came back empty after setting ${url}; restored ${lastGoodUrl || "nothing"}`);
    }
    return info.url;
  };

  let state = localState || initialState();
  let storedRaw = null;
  if (!localState && store) {
    try {
      const stored = await store.get("wd:state");
      storedRaw = stored || null;
      if (stored) state = { ...state, ...JSON.parse(stored) };
    } catch {
      /* run with the last known state */
    }
  }

  const [primary, fallback] = await Promise.all([
    probeHealth(config.primaryBase, config.probeTimeoutMs),
    probeHealth(config.fallbackBase, config.probeTimeoutMs),
  ]);
  report.primary = { ok: primary.ok, detail: primary.detail };
  report.fallback = { ok: fallback.ok, detail: fallback.detail };

  const verdict = decide({ state, primaryHealthy: primary.ok, fallbackHealthy: fallback.ok, now: now(), cfg: config });
  state = verdict.state;
  report.action = verdict.action;
  report.reason = verdict.reason;

  const targetBase = state.active === "fallback" ? config.fallbackBase : config.primaryBase;
  const targetUrl = targetBase ? `${targetBase.replace(/\/$/, "")}${config.webhookPath}` : "";

  // Writes are rationed. The free KV plan allows 1,000 writes a day and a tick
  // a minute would spend 2,880 on its own, so the state key is written only
  // when the state actually changed and the active-host key only when the host
  // changed or its day-long TTL needs refreshing (once every 12 hours).
  const persist = async () => {
    if (!store) return;
    const t = now();
    const activeStale =
      state.activeWritten !== state.active ||
      !state.activeWrittenAt ||
      t - state.activeWrittenAt > 12 * 3600 * 1000;
    if (activeStale) {
      state.activeWritten = state.active;
      state.activeWrittenAt = t;
    }
    const raw = JSON.stringify(state);
    try {
      if (activeStale) await store.put("wd:active", state.active, { expirationTtl: 86400 });
      if (raw !== storedRaw) {
        await store.put("wd:state", raw);
        storedRaw = raw;
      }
    } catch {
      /* the flip matters more than the bookkeeping */
    }
  };

  try {
    if (verdict.action === "to-fallback" || verdict.action === "to-primary") {
      if (!targetUrl) throw new Error("no webhook url for the chosen host");
      report.webhook = await putWebhook(targetUrl, targetBase);
      if (report.webhook !== targetUrl) {
        throw new Error(`webhook did not take: ${report.webhook} != ${targetUrl}`);
      }
      await persist();
      log(`watchdog: ${verdict.action} (${verdict.reason}) -> ${targetUrl}`);
      return report;
    }

    // The counters are saved before the repair below, because a repair that
    // throws must not cost us the count: without it a dead primary never adds
    // up to the two failed probes that move the webhook.
    await persist();

    // No flip due. Still make sure nobody else moved the webhook underneath us.
    if (targetUrl) {
      const info = await telegram.getWebhookInfo();
      report.webhook = info && info.url;
      if (report.webhook !== targetUrl) {
        const drifted = report.webhook;
        try {
          report.webhook = await putWebhook(targetUrl, targetBase);
          report.action = "repair";
          report.repair = `repaired from ${drifted}`;
          // The probe verdict stays in the reason: a repair is an extra event,
          // not a replacement for what the probes saw.
          report.reason = `${verdict.reason}; ${report.repair}`;
          log(`watchdog: repaired the webhook back to ${targetUrl} (${verdict.reason})`);
        } catch (err) {
          // A repair that cannot be made safely is skipped and reported, never
          // attempted blind: a refused setWebhook would wipe the webhook. The
          // failure count the probes produced stays in the reason, so the log
          // never reads as if nothing was wrong with the primary.
          report.repair = `left the webhook alone: ${err && err.message}`;
          report.reason = `${verdict.reason}; ${report.repair}`;
          log(`watchdog: ${report.repair} (${verdict.reason})`);
        }
      }
    }
  } catch (err) {
    report.ok = false;
    report.error = String((err && err.message) || err);
    log(`watchdog: ${report.action} failed: ${report.error}`);
  }
  return report;
}
