// cache.js - one place that decides what may be remembered and for how long.
//
// Why: every tool that asks a service costs a request against a free tier, and
// the same city, song, holiday or repo is asked again and again in the same
// group. A short KV cache turns the second ask into a read.
//
// Rules kept on purpose:
//   - only successful, small, stable answers are stored (nothing that could be
//     a personalised or a one-off answer, nothing over 8 KB, no errors);
//   - every entry has a TTL, and the TTL is the freshness the answer needs, not
//     a number picked to look good;
//   - KV free tier allows about 1000 writes a day, so writes are counted and a
//     cache write is skipped when the day's budget is spent. A read that misses
//     still returns live data, it just does not get stored.

const MAX_BYTES = 8192;
const DAILY_WRITES = 400;
const FLUSH_EVERY = 25;

// [match, ttl seconds, what it is]
const POLICY = [
  ["api.open-meteo.com", 900, "weather, 15 min"],
  ["geocoding-api.open-meteo.com", 86400, "place lookup, 1 day"],
  ["api.sunrise-sunset.org", 21600, "sun times, 6 h"],
  ["date.nager.at", 86400, "public holidays, 1 day"],
  ["earthquake.usgs.gov", 300, "quakes, 5 min"],
  ["api.coingecko.com", 300, "crypto price, 5 min"],
  ["query1.finance.yahoo.com", 300, "stock quote, 5 min"],
  ["hacker-news.firebaseio.com", 600, "hacker news, 10 min"],
  ["hn.algolia.com", 600, "hacker news search, 10 min"],
  ["export.arxiv.org", 3600, "arxiv, 1 h"],
  ["api.github.com", 1800, "github, 30 min"],
  ["api.dictionaryapi.dev", 604800, "dictionary, 7 days"],
  ["api.urbandictionary.com", 86400, "slang, 1 day"],
  ["api.lyrics.ovh", 604800, "lyrics, 7 days"],
  ["store.steampowered.com", 86400, "steam app, 1 day"],
  ["itunes.apple.com", 86400, "itunes lookup, 1 day"],
  ["api.tvmaze.com", 86400, "tv show, 1 day"],
  ["www.themealdb.com", 86400, "recipe, 1 day"],
  ["api.exchangerate.host", 3600, "exchange rate, 1 h"],
  ["openlibrary.org", 86400, "book, 1 day"],
  ["api.wikimedia.org", 86400, "wikipedia, 1 day"],
  ["en.wikipedia.org", 86400, "wikipedia, 1 day"],
  ["api.stackexchange.com", 3600, "stack exchange, 1 h"],
  ["api.quotable.io", 3600, "quote, 1 h"],
  ["zenquotes.io", 3600, "quote, 1 h"],
];
const DEFAULT_TTL = 600;

const stats = { hit: 0, miss: 0, stored: 0, skipped: 0, bytes: 0 };
let activeEnv = null;

export function cacheBegin(env) {
  activeEnv = env || null;
}

export function ttlFor(url) {
  const u = String(url || "");
  for (const [match, ttl] of POLICY) if (u.includes(match)) return ttl;
  return DEFAULT_TTL;
}

export function cacheTable() {
  return POLICY.map(([match, ttl, label]) => ({ match, ttl, label }));
}

export function cacheStats() {
  return { ...stats };
}

function kv() {
  const env = activeEnv;
  return env && env.STATE && typeof env.STATE.get === "function" ? env.STATE : null;
}

function keyFor(url) {
  let h = 0;
  const s = String(url);
  for (let i = 0; i < s.length; i += 1) h = (h * 31 + s.charCodeAt(i)) | 0;
  return `c:${(h >>> 0).toString(36)}:${s.length}`;
}

// The day's write count is kept in memory and flushed every 25 writes, because
// a KV get plus a KV put for every cached answer would cost more than the cache
// saves.
const budget = { day: new Date().toISOString().slice(0, 10), count: 0, dirty: 0, loaded: false };

async function loadBudget(store) {
  const day = new Date().toISOString().slice(0, 10);
  if (budget.day !== day) {
    budget.day = day;
    budget.count = 0;
    budget.dirty = 0;
    budget.loaded = false;
  }
  if (budget.loaded) return budget;
  try {
    const raw = await store.get("cache:day");
    const row = raw ? JSON.parse(raw) : null;
    if (row && row.day === day) budget.count = Number(row.count) || 0;
  } catch {
    /* an unreadable counter starts the day at zero */
  }
  budget.loaded = true;
  return budget;
}

async function flushBudget(store) {
  if (!budget.dirty) return;
  try {
    await store.put("cache:day", JSON.stringify({ day: budget.day, count: budget.count }), { expirationTtl: 90000 });
    budget.dirty = 0;
  } catch {
    /* a lost counter only means the cache tries again later */
  }
}

// get(url) -> stored value or null. Never throws: a cache failure is a miss.
export async function cacheGet(url) {
  const store = kv();
  if (!store) return null;
  try {
    const raw = await store.get(keyFor(url));
    if (!raw) {
      stats.miss += 1;
      return null;
    }
    stats.hit += 1;
    return JSON.parse(raw);
  } catch {
    stats.miss += 1;
    return null;
  }
}

// put(url, value) -> stores when the answer is small and the budget allows.
export async function cachePut(url, value) {
  const store = kv();
  if (!store || value == null) return false;
  let body;
  try {
    body = JSON.stringify(value);
  } catch {
    return false;
  }
  if (body.length > MAX_BYTES) {
    stats.skipped += 1;
    return false;
  }
  try {
    const row = await loadBudget(store);
    if (row.count >= DAILY_WRITES) {
      stats.skipped += 1;
      return false;
    }
    await store.put(keyFor(url), body, { expirationTtl: ttlFor(url) });
    row.count += 1;
    row.dirty += 1;
    stats.stored += 1;
    stats.bytes += body.length;
    if (row.dirty >= FLUSH_EVERY) await flushBudget(store);
    return true;
  } catch {
    stats.skipped += 1;
    return false;
  }
}

// cached(url, fetcher): read, else fetch and store. The fetcher always decides
// what a real answer is; nothing here invents or repairs one.
export async function cached(url, fetcher) {
  const hit = await cacheGet(url);
  if (hit != null) return hit;
  const value = await fetcher();
  if (value != null) await cachePut(url, value);
  return value;
}
