// failover/node-entry.js
// The same second host, on plain Node. Use it on any free Node runtime, on a
// spare machine, or to reproduce the failover locally against the real bot.
//
//   STATE_DRIVER=file STATE_DIR=/tmp/bot-state \
//   TELEGRAM_BOT_TOKEN=... TELEGRAM_WEBHOOK_SECRET=... \
//   PORT=8080 node failover/node-entry.js
//
// The watchdog is not started here; run it separately (failover/watchdog-cron.mjs)
// so one broken process cannot take both jobs down.

import worker from "../index.js";
import { makeKv, driverFromEnv } from "./kv.js";
import { buildEnv, makeHandler, startNodeServer } from "./server.js";

const rawEnv = { ...process.env };
const hostId = rawEnv.HOST_ID || "fallback";
const state = makeKv({ driver: await driverFromEnv(rawEnv) });
const env = buildEnv({ base: rawEnv, state, hostId });
const { handle } = makeHandler({ worker, env, hostId, store: state });

const { port } = await startNodeServer({ handler: handle, port: Number(rawEnv.PORT) || 8080, host: rawEnv.HOST || "0.0.0.0" });
console.log(`telegram-group-bot fallback listening on ${port} (host ${hostId}, store ${rawEnv.STATE_DRIVER})`);
