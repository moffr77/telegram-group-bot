// failover/kv.js
// One KV-compatible object over a remote store, so a second host can read and
// write the same keys the Worker keeps in Cloudflare KV.
//
// The Worker only ever calls get / put / delete / list on env.STATE, keys are
// strings, values are strings, and put may carry { expirationTtl } in seconds.
// A plain object with those four methods is therefore a drop-in replacement,
// which is what this file builds.
//
// Drivers decide where the bytes actually live:
//   memoryDriver()                 tests
//   fileDriver(dir)                one process, or two processes sharing a disk
//   cfKvRestDriver({...})          the Worker's own namespace, over its REST API
//   githubDriver({...})            a private repo used as a key/value store
//
// A short read cache keeps a busy minute from turning into hundreds of remote
// calls. It is deliberately short: two hosts writing the same key must not
// disagree for long, and settings.js already memoises for a minute of its own.

const READ_CACHE_MS = 2000;

export function makeKv({ driver, cacheMs = READ_CACHE_MS, now = Date.now, onOp = null }) {
  const cache = new Map();
  const op = (name) => {
    if (onOp) {
      try {
        onOp(name);
      } catch {
        /* counting must never break a request */
      }
    }
  };
  return {
    driver,
    async get(key) {
      const k = String(key);
      const hit = cache.get(k);
      if (hit && now() - hit.at < cacheMs) return hit.value;
      op("get");
      const value = await driver.get(k);
      cache.set(k, { at: now(), value });
      return value;
    },
    async put(key, value, options) {
      const k = String(key);
      const text = String(value);
      const raw = options && options.expirationTtl ? Number(options.expirationTtl) : 0;
      // Cloudflare KV refuses anything under a minute; keep the same floor so a
      // key that lives on either store expires at the same moment.
      const ttl = raw > 0 ? Math.max(60, Math.floor(raw)) : 0;
      op("put");
      await driver.put(k, text, ttl);
      cache.set(k, { at: now(), value: text });
    },
    async delete(key) {
      const k = String(key);
      op("delete");
      await driver.delete(k);
      cache.delete(k);
    },
    async list({ prefix = "", cursor } = {}) {
      op("list");
      const page = await driver.list(String(prefix), cursor);
      return {
        keys: (page.keys || []).map((name) => ({ name })),
        list_complete: Boolean(page.complete),
        cursor: page.complete ? undefined : page.cursor,
      };
    },
  };
}


// --- portable base64 (Deno, Node and Workers all have btoa/atob) -------------

function b64encode(text) {
  const bytes = new TextEncoder().encode(String(text));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function b64decode(value) {
  const binary = atob(String(value || "").replace(/\s+/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function b64url(text) {
  return b64encode(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(value) {
  const padded = String(value).replace(/-/g, "+").replace(/_/g, "/");
  return b64decode(padded + "=".repeat((4 - (padded.length % 4)) % 4));
}

// --- memory ------------------------------------------------------------------

export function memoryDriver() {
  const map = new Map();
  return {
    async get(key) {
      const entry = map.get(key);
      if (!entry) return null;
      if (entry.exp && Date.now() > entry.exp) {
        map.delete(key);
        return null;
      }
      return entry.value;
    },
    async put(key, value, ttl) {
      map.set(key, { value, exp: ttl ? Date.now() + ttl * 1000 : 0 });
    },
    async delete(key) {
      map.delete(key);
    },
    async list(prefix) {
      const keys = [...map.keys()].filter((k) => k.startsWith(prefix)).sort();
      return { keys, complete: true };
    },
    size() {
      return map.size;
    },
  };
}

// --- shared directory --------------------------------------------------------

// One file per key, so two processes on the same disk (or two tests) share it
// exactly the way two hosts share a remote store.
export async function fileDriver(dir) {
  // Imported lazily so a Worker or Deno bundle that never uses this driver
  // never pulls in a node builtin.
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  await fs.mkdir(dir, { recursive: true }).catch(() => {});
  const fileFor = (key) => path.join(dir, b64url(key) + ".json");
  return {
    async get(key) {
      try {
        const raw = await fs.readFile(fileFor(key), "utf8");
        const entry = JSON.parse(raw);
        if (entry.exp && Date.now() > entry.exp) return null;
        return entry.value;
      } catch {
        return null;
      }
    },
    async put(key, value, ttl) {
      const entry = { value, exp: ttl ? Date.now() + ttl * 1000 : 0, key };
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(fileFor(key), JSON.stringify(entry), "utf8");
    },
    async delete(key) {
      try {
        await fs.unlink(fileFor(key));
      } catch {
        /* already gone */
      }
    },
    async list(prefix) {
      let names = [];
      try {
        names = await fs.readdir(dir);
      } catch {
        return { keys: [], complete: true };
      }
      const keys = [];
      for (const name of names) {
        if (!name.endsWith(".json")) continue;
        try {
          const entry = JSON.parse(await fs.readFile(path.join(dir, name), "utf8"));
          if (entry.exp && Date.now() > entry.exp) continue;
          const key = entry.key || fromB64url(name.slice(0, -5));
          if (key.startsWith(prefix)) keys.push(key);
        } catch {
          /* a half written file is not a key */
        }
      }
      keys.sort();
      return { keys, complete: true };
    },
  };
}

// --- Cloudflare KV over its REST API ----------------------------------------

// The same namespace the Worker is bound to. Nothing to migrate, nothing to
// keep in sync: both hosts read and write one store.
//
// Token scope needed: Account > Workers KV Storage > Edit, on this account.
export function cfKvRestDriver({ accountId, namespaceId, apiToken, apiBase = "https://api.cloudflare.com/client/v4" }) {
  if (!accountId || !namespaceId || !apiToken) throw new Error("cfKvRestDriver needs accountId, namespaceId and apiToken");
  const root = `${apiBase}/accounts/${accountId}/storage/kv/namespaces/${namespaceId}`;
  const headers = { authorization: `Bearer ${apiToken}` };
  const enc = (key) => encodeURIComponent(key);

  async function call(url, init) {
    const res = await fetch(url, { ...init, headers: { ...headers, ...(init && init.headers) } });
    const text = await res.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    return { status: res.status, body, text };
  }

  return {
    async get(key) {
      const res = await call(`${root}/values/${enc(key)}`);
      if (res.status === 404) return null;
      if (res.status !== 200) throw new Error(`kv get ${key}: ${res.status} ${res.text.slice(0, 200)}`);
      return res.text;
    },
    async put(key, value, ttl) {
      const query = ttl ? `?expiration_ttl=${ttl}` : "";
      const res = await call(`${root}/values/${enc(key)}${query}`, { method: "PUT", body: value });
      if (res.status !== 200 || (res.body && res.body.success === false)) {
        throw new Error(`kv put ${key}: ${res.status} ${res.text.slice(0, 200)}`);
      }
    },
    async delete(key) {
      const res = await call(`${root}/values/${enc(key)}`, { method: "DELETE" });
      if (res.status !== 200 && res.status !== 404) throw new Error(`kv delete ${key}: ${res.status}`);
    },
    async list(prefix, cursor) {
      const params = new URLSearchParams({ prefix: String(prefix || ""), limit: "1000" });
      if (cursor) params.set("cursor", cursor);
      const res = await call(`${root}/keys?${params}`);
      if (res.status !== 200 || !res.body) throw new Error(`kv list ${prefix}: ${res.status} ${res.text.slice(0, 200)}`);
      const keys = (res.body.result || []).map((row) => row.name);
      const info = res.body.result_info || {};
      const next = info.cursor || "";
      return { keys, complete: !next, cursor: next || undefined };
    },
  };
}

// --- a private repo used as a key/value store --------------------------------

// The no-new-account option: the keys live as files in a private repo the bot
// owner already controls. Slower than a KV service (one HTTPS round trip per
// operation, and every write is a commit), so it is the fallback of the
// fallback. TTLs are kept inside the file because a repo has no expiry.
const GH_WRAP = "__kv";

export function githubDriver({ owner, repo, token, branch = "main", prefix = "kv", apiBase = "https://api.github.com" }) {
  if (!owner || !repo || !token) throw new Error("githubDriver needs owner, repo and token");
  const headers = {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "user-agent": "telegram-group-bot-failover",
    "x-github-api-version": "2022-11-28",
  };
  const keyToPath = (key) =>
    [prefix, ...String(key).split(":").map((part) => encodeURIComponent(part) || "%20")].join("/");

  async function call(url, init) {
    const res = await fetch(url, { ...init, headers: { ...headers, ...(init && init.headers) } });
    const text = await res.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    return { status: res.status, body, text };
  }

  async function readFile(filePath) {
    const res = await call(`${apiBase}/repos/${owner}/${repo}/contents/${filePath}?ref=${encodeURIComponent(branch)}`);
    if (res.status === 404) return null;
    if (res.status !== 200) throw new Error(`gh read ${filePath}: ${res.status} ${res.text.slice(0, 200)}`);
    const content = b64decode(res.body.content || "");
    return { sha: res.body.sha, content };
  }

  return {
    async get(key) {
      const file = await readFile(keyToPath(key));
      if (!file) return null;
      try {
        const parsed = JSON.parse(file.content);
        if (parsed && parsed[GH_WRAP]) {
          if (parsed.exp && Date.now() > parsed.exp) return null;
          return parsed.value;
        }
      } catch {
        /* a plain value written by hand */
      }
      return file.content;
    },
    async put(key, value, ttl) {
      const filePath = keyToPath(key);
      const existing = await readFile(filePath);
      const payload = JSON.stringify({ [GH_WRAP]: 1, value, exp: ttl ? Date.now() + ttl * 1000 : 0 });
      const body = {
        message: `kv: set ${key}`,
        content: b64encode(payload),
        branch,
      };
      if (existing) body.sha = existing.sha;
      const res = await call(`${apiBase}/repos/${owner}/${repo}/contents/${filePath}`, {
        method: "PUT",
        body: JSON.stringify(body),
        headers: { "content-type": "application/json" },
      });
      if (res.status !== 200 && res.status !== 201) throw new Error(`gh put ${key}: ${res.status} ${res.text.slice(0, 200)}`);
    },
    async delete(key) {
      const filePath = keyToPath(key);
      const existing = await readFile(filePath);
      if (!existing) return;
      const res = await call(`${apiBase}/repos/${owner}/${repo}/contents/${filePath}`, {
        method: "DELETE",
        body: JSON.stringify({ message: `kv: delete ${key}`, sha: existing.sha, branch }),
        headers: { "content-type": "application/json" },
      });
      if (res.status !== 200 && res.status !== 404) throw new Error(`gh delete ${key}: ${res.status}`);
    },
    async list(prefixName) {
      const wanted = String(prefixName || "");
      const keys = [];
      const walk = async (dirPath, depth) => {
        if (depth > 6) return;
        const res = await call(`${apiBase}/repos/${owner}/${repo}/contents/${dirPath}?ref=${encodeURIComponent(branch)}`);
        if (res.status === 404) return;
        if (res.status !== 200 || !Array.isArray(res.body)) {
          throw new Error(`gh list ${dirPath}: ${res.status} ${res.text.slice(0, 200)}`);
        }
        for (const entry of res.body) {
          if (entry.type === "dir") {
            await walk(entry.path, depth + 1);
            continue;
          }
          if (entry.type !== "file") continue;
          const parts = entry.path.split("/").slice(1).map((part) => decodeURIComponent(part));
          const key = parts.join(":");
          if (!key.startsWith(wanted)) continue;
          const file = await readFile(entry.path);
          if (!file) continue;
          try {
            const parsed = JSON.parse(file.content);
            if (parsed && parsed[GH_WRAP] && parsed.exp && Date.now() > parsed.exp) continue;
          } catch {
            /* plain value */
          }
          keys.push(key);
        }
      };
      await walk(prefix, 0);
      keys.sort();
      return { keys, complete: true };
    },
  };
}

// --- choosing a driver from the environment ---------------------------------

export async function driverFromEnv(env) {
  const kind = String((env && env.STATE_DRIVER) || "").toLowerCase();
  if (kind === "memory") return memoryDriver();
  if (kind === "file") return fileDriver(env.STATE_DIR || "/tmp/bot-state");
  if (kind === "github") {
    return githubDriver({
      owner: env.GH_OWNER,
      repo: env.GH_REPO,
      token: env.GH_TOKEN,
      branch: env.GH_BRANCH || "main",
      prefix: env.GH_PREFIX || "kv",
    });
  }
  if (kind === "cfkv") {
    return cfKvRestDriver({
      accountId: env.CF_ACCOUNT_ID,
      namespaceId: env.CF_KV_NAMESPACE_ID,
      apiToken: env.CF_API_TOKEN,
    });
  }
  throw new Error(`STATE_DRIVER is not set or unknown: "${kind}"`);
}
