// failover/server.js
// The second host: the same Worker handler, on a runtime that is not
// Cloudflare, with env.STATE pointed at the shared store.
//
// The Worker's own router already answers /health, /telegram/webhook and the
// owner routes, so this file only has to build a Request, call the handler, and
// make sure the work the handler scheduled actually finishes before the
// response goes out. On Cloudflare, ctx.waitUntil keeps that work alive; on a
// plain Node or Deno process there is nothing keeping it alive but us.

import http from "node:http";

export function buildEnv({ base = {}, state, hostId = "fallback" }) {
  return { ...base, STATE: state, HOST_ID: hostId };
}

export function makeHandler({ worker, env, hostId = "fallback", store = null, activeKey = "wd:active" }) {
  const started = Date.now();

  async function isActive() {
    if (!store) return true;
    try {
      return (await store.get(activeKey)) === hostId;
    } catch {
      return false;
    }
  }

  async function handle(request) {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      const active = await isActive();
      return new Response(
        JSON.stringify({
          ok: true,
          service: "telegram-group-bot",
          host: hostId,
          active,
          state: env.STATE ? "remote" : "memory",
          uptime_s: Math.round((Date.now() - started) / 1000),
          token_configured: Boolean(env.TELEGRAM_BOT_TOKEN),
          webhook_secret: Boolean(env.TELEGRAM_WEBHOOK_SECRET),
        }),
        { status: 200, headers: { "content-type": "application/json; charset=utf-8" } }
      );
    }

    const pending = new Set();
    const ctx = {
      waitUntil(promise) {
        const p = Promise.resolve(promise).catch(() => {});
        pending.add(p);
        p.finally(() => pending.delete(p));
      },
      passThroughOnException() {},
    };

    const response = await worker.fetch(request, env, ctx);
    // Drain: the handler answers Telegram in milliseconds and does the real
    // work here, so the process has to stay alive until that work is done.
    let rounds = 0;
    while (pending.size && rounds < 40) {
      rounds += 1;
      await Promise.allSettled([...pending]);
    }
    return response;
  }

  return { handle, isActive, env };
}

// --- Node adapter (local tests, or any free Node host) -----------------------

export function startNodeServer({ handler, port = 0, host = "127.0.0.1" }) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = chunks.length ? Buffer.concat(chunks) : undefined;
        const url = `http://${req.headers.host || `${host}:${port}`}${req.url}`;
        const request = new Request(url, {
          method: req.method,
          headers: req.headers,
          body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
        });
        const response = await handler(request);
        const payload = Buffer.from(await response.arrayBuffer());
        const headers = {};
        response.headers.forEach((value, key) => {
          headers[key] = value;
        });
        res.writeHead(response.status, headers);
        res.end(payload);
      } catch (err) {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end(`host error: ${(err && err.message) || err}`);
      }
    });
    server.listen(port, host, () => resolve({ server, port: server.address().port }));
  });
}
