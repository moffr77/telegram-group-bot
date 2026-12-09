// kvindex.js - which keys exist, without listing KV all day.
//
// The cron runs eleven sweeps a minute and each one needs to know which keys it
// should look at. Listing for that costs a list request per prefix per sweep:
// eleven a minute is 15,840 a day, and Workers Free allows 1,000. The allowance
// was gone before noon, and every sweep after that threw and did nothing until
// midnight UTC. Keeping the key set in the isolate only bought a few minutes,
// because the platform runs cron invocations statelessly.
//
// So the key set lives in KV: one small index key per prefix, holding the keys
// that exist under it. A sweep reads the index instead of listing, and anything
// that creates a key a sweep must see at once adds it to the index. An index is
// rebuilt from a real listing at most once every six hours, which is four lists
// per prefix a day instead of eleven a minute, and that rebuild also repairs an
// entry a race dropped. If a listing fails, the index keeps the sweeps working
// from what it already knows. The only cost of a long interval is that a deleted
// key can stay listed until the next rebuild, which costs one read and is
// skipped.
//
// Reads are the roomy quota (100,000 a day), so paying one read per sweep is the
// trade this makes.

const REBUILD_MS = 6 * 60 * 60 * 1000;
const INDEX_TTL = 7 * 86400;

// Prefixes worth indexing: a key a sweep looks for, created now and then. The
// hot ones (participation points, join counters, per-message streaks) are left
// out on purpose: they change with ordinary traffic and an index write on every
// message would spend the write quota the bot needs for real state.
const INDEXED = new Set(["chat:", "g:", "mute:", "ban:", "rem:", "cap:", "notify:", "afk:", "p:"]);

export function listPrefix(key) {
  const text = String(key);
  const cut = text.indexOf(":");
  return cut === -1 ? text : text.slice(0, cut + 1);
}

const indexKey = (prefix) => `idx:${prefix}`;

async function readIndex(env, prefix) {
  try {
    const raw = await env.STATE.get(indexKey(prefix));
    if (!raw) return null;
    const row = JSON.parse(raw);
    return row && Array.isArray(row.keys) ? row : null;
  } catch {
    return null;
  }
}

// kvList(env, prefix) -> the keys under a prefix, from the index when it is fresh.
export async function kvList(env, prefix) {
  if (!env.STATE || typeof env.STATE.list !== "function") return [];
  const row = await readIndex(env, prefix);
  const now = Date.now();
  if (row && now - Number(row.at || 0) < REBUILD_MS) return row.keys;
  const out = [];
  let cursor;
  try {
    do {
      const page = await env.STATE.list({ prefix, cursor });
      for (const key of page.keys || []) out.push(key.name);
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
  } catch {
    // The day's list allowance is spent, or KV is unhappy: the index is still
    // the best answer available and keeps the sweeps running.
    return row ? row.keys : [];
  }
  try {
    await env.STATE.put(indexKey(prefix), JSON.stringify({ at: now, keys: out }), { expirationTtl: INDEX_TTL });
  } catch {
    /* an index that cannot be stored only costs the next sweep a listing */
  }
  return out;
}

// kvListFresh(env, prefix) -> a real listing, for the rare caller that must be
// certain the index is current (a broadcast counting the groups it will reach).
export async function kvListFresh(env, prefix) {
  if (!env.STATE || typeof env.STATE.list !== "function") return [];
  const out = [];
  let cursor;
  try {
    do {
      const page = await env.STATE.list({ prefix, cursor });
      for (const key of page.keys || []) out.push(key.name);
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
  } catch {
    const row = await readIndex(env, prefix);
    return row ? row.keys : [];
  }
  try {
    await env.STATE.put(indexKey(prefix), JSON.stringify({ at: Date.now(), keys: out }), { expirationTtl: INDEX_TTL });
  } catch {
    /* the next sweep will list instead */
  }
  return out;
}

// indexAdd(env, key) -> make sure the next sweep sees a key that was just created.
export async function indexAdd(env, key) {
  if (!env.STATE || !key) return;
  const prefix = listPrefix(key);
  if (!INDEXED.has(prefix)) return;
  try {
    const row = (await readIndex(env, prefix)) || { at: 0, keys: [] };
    if (row.keys.includes(key)) return;
    row.keys.push(key);
    await env.STATE.put(indexKey(prefix), JSON.stringify(row), { expirationTtl: INDEX_TTL });
  } catch {
    /* the hourly rebuild will pick the key up instead */
  }
}
