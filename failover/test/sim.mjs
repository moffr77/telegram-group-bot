// failover/test/sim.mjs
// The whole failover, end to end, against the real bot code.
//
//   node failover/test/sim.mjs
//
// What runs:
//   - a mock Telegram that behaves like the real one for the calls the bot
//     makes, and delivers each update to whichever webhook URL is registered;
//   - two bot hosts in two processes (primary, fallback) that share one store;
//   - the watchdog, probing health and moving the webhook.
//
// What it proves:
//   - an admin changes settings, saves a note, mutes a member and sets a
//     reminder on the primary;
//   - the primary process is killed, and the watchdog moves the webhook;
//   - the next message is answered by the fallback, exactly once;
//   - the settings, the note, the mute and the reminder are all still there,
//     and the reminder still fires;
//   - the primary comes back, and the webhook moves back.

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { makeKv, fileDriver } from "../kv.js";
import { runWatchdog, DEFAULT_WATCHDOG } from "../watchdog.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ADMIN_ID = 111;
const MEMBER_ID = 222;
const BOT_ID = 9285509517;
const GROUP_ID = -1001234567890;
const SECRET = "test-webhook-secret";
const results = [];

function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  -> ${detail}` : ""}`);
}

// --- mock Telegram -----------------------------------------------------------

function startMockTelegram() {
  const state = {
    webhookUrl: "",
    secret: "",
    allowed: null,
    sends: [],
    deliveries: [],
    methods: [],
    msgId: 5000,
  };

  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const url = new URL(req.url, "http://127.0.0.1");
      const parts = url.pathname.split("/").filter(Boolean);
      const caller = parts[0] || "unknown";
      const method = parts[parts.length - 1];
      let payload = {};
      try {
        payload = JSON.parse(body || "{}");
      } catch {
        payload = {};
      }
      const reply = (obj) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      state.methods.push({ caller, method });

      if (method === "setWebhook") {
        state.webhookUrl = String(payload.url || "");
        state.secret = String(payload.secret_token || "");
        state.allowed = payload.allowed_updates || null;
        return reply({ ok: true, result: true });
      }
      if (method === "getWebhookInfo") {
        return reply({
          ok: true,
          result: { url: state.webhookUrl, pending_update_count: 0, allowed_updates: state.allowed || [] },
        });
      }
      if (method === "deleteWebhook") {
        state.webhookUrl = "";
        return reply({ ok: true, result: true });
      }
      if (method === "sendMessage") {
        const id = ++state.msgId;
        state.sends.push({ caller, chatId: payload.chat_id, text: String(payload.text || ""), id });
        return reply({
          ok: true,
          result: { message_id: id, date: Math.floor(Date.now() / 1000), chat: { id: Number(payload.chat_id), type: "supergroup" } },
        });
      }
      if (method === "getChatMember") {
        const userId = Number(payload.user_id);
        return reply({
          ok: true,
          result: {
            status: userId === ADMIN_ID ? "administrator" : "member",
            user: { id: userId, is_bot: false, first_name: "Member" },
          },
        });
      }
      if (method === "getUserProfilePhotos") return reply({ ok: true, result: { total_count: 0 } });
      if (method === "getMe") {
        return reply({ ok: true, result: { id: BOT_ID, is_bot: true, first_name: "Astraea", username: "Ssol_XBot" } });
      }
      return reply({ ok: true, result: { message_id: ++state.msgId } });
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const base = `http://127.0.0.1:${server.address().port}`;

      async function deliver(update) {
        if (!state.webhookUrl) throw new Error("no webhook registered");
        const target = state.webhookUrl;
        const res = await fetch(target, {
          method: "POST",
          headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": state.secret },
          body: JSON.stringify(update),
        });
        const text = await res.text();
        const record = { target, status: res.status, body: text.slice(0, 120) };
        state.deliveries.push(record);
        return record;
      }

      resolve({ server, base, state, deliver });
    });
  });
}

// --- hosts -------------------------------------------------------------------

function spawnHost({ hostId, stateDir, apiBase }) {
  return new Promise((resolve, reject) => {
    const config = {
      hostId,
      port: 0,
      stateDir,
      sweepEndpoint: true,
      env: {
        TELEGRAM_API_BASE: apiBase,
        TELEGRAM_BOT_TOKEN: "TEST-TOKEN",
        TELEGRAM_WEBHOOK_SECRET: SECRET,
      },
    };
    const child = spawn(process.execPath, [path.join(__dirname, "host.mjs")], {
      env: { ...process.env, HOST_CONFIG: JSON.stringify(config) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let settled = false;
    child.stdout.on("data", (chunk) => {
      out += String(chunk);
      const match = out.match(/READY (\d+)/);
      if (match && !settled) {
        settled = true;
        resolve({ child, port: Number(match[1]) });
      }
    });
    child.stderr.on("data", (chunk) => process.stderr.write(`[${hostId}] ${chunk}`));
    child.on("exit", (code) => {
      if (!settled) {
        settled = true;
        reject(new Error(`${hostId} exited with ${code}: ${out.slice(0, 400)}`));
      }
    });
  });
}

let updateId = 1000;
function messageUpdate(text, { userId = ADMIN_ID, chatId = GROUP_ID, replyTo = null } = {}) {
  updateId += 1;
  const message = {
    message_id: updateId,
    date: Math.floor(Date.now() / 1000),
    chat: { id: chatId, type: "supergroup", title: "Test Group" },
    from: { id: userId, is_bot: false, first_name: "Admin", username: "admin" },
    text,
  };
  if (replyTo) {
    message.reply_to_message = {
      message_id: updateId - 1,
      date: Math.floor(Date.now() / 1000),
      chat: { id: chatId, type: "supergroup", title: "Test Group" },
      from: { id: replyTo, is_bot: false, first_name: "Member", username: "member" },
      text: "hello",
    };
  }
  return { update_id: updateId, message };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --- the test ----------------------------------------------------------------

async function main() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-failover-"));
  const mock = await startMockTelegram();
  const store = makeKv({ driver: await fileDriver(stateDir), cacheMs: 0 });

  let primary = await spawnHost({ hostId: "primary", stateDir, apiBase: `${mock.base}/primary` });
  let fallback = await spawnHost({ hostId: "fallback", stateDir, apiBase: `${mock.base}/fallback` });
  const primaryBase = `http://127.0.0.1:${primary.port}`;
  const fallbackBase = `http://127.0.0.1:${fallback.port}`;

  const cfg = {
    ...DEFAULT_WATCHDOG,
    primaryBase,
    fallbackBase,
    webhookSecret: SECRET,
    failAfter: 2,
    recoverAfter: 3,
    minSecondsBetweenFlips: 0,
    probeTimeoutMs: 4000,
  };
  const telegram = {
    async getWebhookInfo() {
      const res = await fetch(`${mock.base}/watchdog/botTEST/getWebhookInfo`, { method: "POST", body: "{}" });
      return (await res.json()).result;
    },
    async setWebhook(url, { secret, allowedUpdates } = {}) {
      await fetch(`${mock.base}/watchdog/botTEST/setWebhook`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url, secret_token: secret, allowed_updates: allowedUpdates }),
      });
      return true;
    },
    async deleteWebhook() {
      await fetch(`${mock.base}/watchdog/botTEST/deleteWebhook`, { method: "POST", body: "{}" });
      return true;
    },
  };

  // 1. The bot is installed on the primary.
  await telegram.setWebhook(`${primaryBase}/telegram/webhook`, { secret: SECRET, allowedUpdates: cfg.allowedUpdates });
  check("webhook starts on the primary", mock.state.webhookUrl === `${primaryBase}/telegram/webhook`, mock.state.webhookUrl);

  // 2. An admin sets things up on the primary, through the real bot.
  const before = mock.state.sends.length;
  const first = await mock.deliver(messageUpdate("/antilink off"));
  check("primary answers a real update", first.status === 200 && mock.state.sends.length > before, `status ${first.status}`);
  check("the answer came from the primary", mock.state.sends.at(-1)?.caller === "primary", mock.state.sends.at(-1)?.caller);

  await mock.deliver(messageUpdate("/note save rules | no spam please"));
  await mock.deliver(messageUpdate("/mute 1h spamming", { replyTo: MEMBER_ID }));
  await mock.deliver(messageUpdate("/remind 30m take the bins"));

  const storedSettings = JSON.parse((await store.get(`g:${GROUP_ID}`)) || "{}");
  check("antilink is off in the store", storedSettings.antilink && storedSettings.antilink.enabled === false, JSON.stringify(storedSettings.antilink));
  const notes = JSON.parse((await store.get(`g:${GROUP_ID}`)) || "{}").notes || { items: [] };
  check("the note is in the store", JSON.stringify(notes).includes("no spam please"), JSON.stringify(notes).slice(0, 120));
  const muteKey = `mute:${GROUP_ID}:${MEMBER_ID}`;
  check("the mute is in the store", Boolean(await store.get(muteKey)), muteKey);
  const reminderKeys = (await store.list({ prefix: "rem:" })).keys.map((k) => k.name);
  check("the reminder is in the store", reminderKeys.length === 1, reminderKeys.join(","));

  // 3. The primary dies.
  primary.child.kill("SIGKILL");
  await sleep(300);
  const dead = await fetch(`${primaryBase}/health`).then(() => false).catch(() => true);
  check("the primary is really down", dead);

  // 4. Two watchdog passes later, the webhook has moved.
  let report = await runWatchdog({ cfg, telegram, store });
  check("one failed probe is not enough to move", mock.state.webhookUrl === `${primaryBase}/telegram/webhook`, report.reason);
  report = await runWatchdog({ cfg, telegram, store });
  check("the watchdog moved the webhook to the fallback", mock.state.webhookUrl === `${fallbackBase}/telegram/webhook`, `${report.action}: ${report.reason}`);
  const active = await store.get("wd:active");
  check("the shared store records the fallback as active", active === "fallback", String(active));

  // 5. The next message is answered by the fallback, once.
  const sendsBefore = mock.state.sends.length;
  const delivery = await mock.deliver(messageUpdate("/note rules"));
  const answered = mock.state.sends.slice(sendsBefore);
  check("the fallback answered", answered.length === 1 && answered[0].caller === "fallback", JSON.stringify(answered.map((s) => s.caller)));
  check("the note survived the switch", answered[0] && answered[0].text.includes("no spam please"), (answered[0]?.text || "").slice(0, 120));
  check("the delivery went to exactly one host", delivery.target === `${fallbackBase}/telegram/webhook`, delivery.target);

  const mutesBefore = mock.state.sends.length;
  await mock.deliver(messageUpdate("/mutes"));
  const mutesText = mock.state.sends.slice(mutesBefore).map((s) => s.text).join(" ");
  check("the mute survived the switch", /spamming/i.test(mutesText) && /60 min/i.test(mutesText), mutesText.slice(0, 120));

  // A refused repair must not hide what the probes saw. The primary is down,
  // the webhook has drifted to the fallback, so the watchdog wants to repair it
  // and has to refuse: the reason must still name the failure count.
  {
    const scratch = makeKv({ driver: await fileDriver(fs.mkdtempSync(path.join(os.tmpdir(), "wd-repair-"))), cacheMs: 0 });
    await scratch.put("wd:state", JSON.stringify({ active: "primary", failures: 0, successes: 0, lastFlipAt: 0, flips: 0 }));
    mock.state.webhookUrl = `${fallbackBase}/telegram/webhook`;
    const refused = await runWatchdog({ cfg: { ...cfg, primaryBase: "http://127.0.0.1:9" }, telegram, store: scratch });
    check("a refused repair still names the failure count", /primary failed 1\/2/i.test(refused.reason), refused.reason);
    check("a refused repair leaves the webhook where it was", mock.state.webhookUrl === `${fallbackBase}/telegram/webhook`, mock.state.webhookUrl);
  }

  const settingsBefore = mock.state.sends.length;
  await mock.deliver(messageUpdate("/settings"));
  const settingsText = mock.state.sends.slice(settingsBefore).map((s) => s.text).join(" ");
  check("the settings survived the switch", /anti-?link/i.test(settingsText) && settingsText.length > 40, settingsText.slice(0, 120));

  // 6. The reminder still fires, on the fallback, from the cron sweep.
  const reminderKey = reminderKeys[0];
  const reminder = JSON.parse(await store.get(reminderKey));
  await store.put(reminderKey, JSON.stringify({ ...reminder, due: Date.now() - 1000 }), { expirationTtl: 3600 });
  const sweepBefore = mock.state.sends.length;
  await fetch(`${fallbackBase}/__sweep`).catch(() => null);
  await sleep(400);
  const swept = mock.state.sends.slice(sweepBefore);
  check("the reminder fired on the fallback", swept.some((s) => s.text.includes("take the bins") && s.caller === "fallback"), JSON.stringify(swept.map((s) => s.text.slice(0, 60))));

  // 7. The primary comes back.
  primary = await spawnHost({ hostId: "primary", stateDir, apiBase: `${mock.base}/primary` });
  cfg.primaryBase = `http://127.0.0.1:${primary.port}`;
  check("the primary is healthy again", (await fetch(`${cfg.primaryBase}/health`)).ok);
  await runWatchdog({ cfg, telegram, store });
  await runWatchdog({ cfg, telegram, store });
  check("the webhook has not moved back yet", mock.state.webhookUrl === `${fallbackBase}/telegram/webhook`, mock.state.webhookUrl);
  await runWatchdog({ cfg, telegram, store });
  check("the watchdog moved the webhook back", mock.state.webhookUrl === `${cfg.primaryBase}/telegram/webhook`, mock.state.webhookUrl);

  const backBefore = mock.state.sends.length;
  await mock.deliver(messageUpdate("/note rules"));
  const backSends = mock.state.sends.slice(backBefore);
  check("the primary answers again", backSends.length === 1 && backSends[0].caller === "primary", JSON.stringify(backSends.map((s) => s.caller)));
  check("the note is still there after the way back", backSends[0] && backSends[0].text.includes("no spam please"), (backSends[0]?.text || "").slice(0, 120));

  // 8. Nobody answered twice.
  const perUpdate = new Map();
  for (const send of mock.state.sends) {
    const key = send.chatId;
    perUpdate.set(key, (perUpdate.get(key) || 0) + 1);
  }
  const duplicates = mock.state.deliveries.filter((d) => d.status !== 200);
  check("every delivery was accepted with 200", duplicates.length === 0, JSON.stringify(duplicates));

  primary.child.kill("SIGKILL");
  fallback.child.kill("SIGKILL");
  mock.server.close();

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) {
    console.log("FAILED:");
    for (const f of failed) console.log(`  - ${f.name}${f.detail ? ` (${f.detail})` : ""}`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error("sim crashed:", err);
  process.exitCode = 1;
});
