// failover/test/host.mjs
// One bot host in its own process, so two hosts in a test share nothing but
// the store. The Worker's own handler does the work; this file only supplies
// env.STATE from the shared store and a port.
//
//   HOST_CONFIG='{"hostId":"primary","port":0,"stateDir":"/tmp/x","env":{...}}' node host.mjs
//
// Prints one line when it is listening:  READY <port>

import worker from "../../index.js";
import { makeKv, fileDriver } from "../kv.js";
import { buildEnv, makeHandler, startNodeServer } from "../server.js";

const cfg = JSON.parse(process.env.HOST_CONFIG || "{}");
const driver = await fileDriver(cfg.stateDir);
const state = makeKv({ driver });
const env = buildEnv({ base: cfg.env || {}, state, hostId: cfg.hostId });
const { handle } = makeHandler({ worker, env, hostId: cfg.hostId, store: state });

const wrapped = async (request) => {
  const url = new URL(request.url);
  // Test only: run the cron sweeps now instead of waiting for a scheduler.
  if (cfg.sweepEndpoint && url.pathname === "/__sweep") {
    await worker.scheduled({ cron: "* * * * *", scheduledTime: Date.now() }, env, {
      waitUntil(p) {
        return Promise.resolve(p).catch(() => {});
      },
    });
    return new Response(JSON.stringify({ ok: true, swept: true }), { headers: { "content-type": "application/json" } });
  }
  return handle(request);
};

const { port } = await startNodeServer({ handler: wrapped, port: cfg.port || 0 });
console.log(`READY ${port}`);

process.on("SIGTERM", () => process.exit(0));
