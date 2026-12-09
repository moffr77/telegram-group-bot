import { indexAdd } from "./kvindex.js";
// settings.js
// Per-group settings, strikes, the message log used by /summary, and the
// admin cache. Everything lives in the KV namespace bound as STATE when there
// is one, and in the isolate's memory otherwise (the bot still works, state
// just does not survive a restart).

const memory = new Map();
const logMemory = new Map();
const logCounter = new Map();
const adminCache = new Map();
const seenMemory = new Map();

const DAY = 60 * 60 * 24;
const SETTINGS_TTL = DAY * 30;
const LOG_TTL = DAY * 3;
const LOG_LIMIT = 120;
const ADMIN_TTL_MS = 5 * 60 * 1000;

export const DEFAULT_SETTINGS = {
  welcome: {
    enabled: true,
    text: "Welcome {name} to {chat} 👋\nType /help if you need anything.",
  },
  antilink: { enabled: true, allowDomains: [] },
  antispam: {
    enabled: true,
    floodMessages: 6,
    floodSeconds: 10,
    blockForwards: true,
    bannedWords: [],
    // Ask the model about messages the keyword and link rules let through.
    ai: true,
  },
  anticaps: { enabled: false, minLength: 12, percent: 70 },
  antiforward: { enabled: true },
  serviceDelete: { enabled: false },
  tts: { enabled: false, auto: false, voice: "" },
  voiceAnnounce: { time: "", text: "", lastRun: "" },
  raid: { enabled: true, threshold: 20, locked: false },
  feed: { enabled: true, channels: [] },
  digest: { enabled: false, time: "", count: 50, lastRun: "" },
  voice: { enabled: false, reply: false },
  filters: { items: [] },
  notes: { items: [] },
  roles: { items: [] },
  escalation: { muteAfter: 3, banAfter: 5, muteMinutes: 60, expireDays: 0 },
  ai: { enabled: true, replyOnMention: true },
  rules: { text: "", gate: false },
  quiz: { enabled: true, daily: "", bank: [] },
  points: { weeklyReset: false, lastReset: "" },
  challenge: { title: "", deadline: "", startedAt: 0, reminded: false, participants: [] },
  game: { active: false },
  slowmode: { seconds: 0 },
  logs: { channelId: "" },
  xp: { enabled: true, cooldownSeconds: 60, perMessage: 5 },
  rep: { enabled: true },
  captcha: { enabled: false, timeoutSeconds: 120, offByDefault: false },
  log: { enabled: true },
  fsub: { channel: "" },
  lang: "en",
};

function hasKv(env) {
  return Boolean(env && env.STATE && typeof env.STATE.get === "function");
}

async function kvGet(env, key) {
  if (hasKv(env)) {
    const raw = await env.STATE.get(key);
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return memory.has(key) ? memory.get(key) : null;
}

async function kvPut(env, key, value, ttlSeconds) {
  if (hasKv(env)) {
    await env.STATE.put(key, JSON.stringify(value), ttlSeconds ? { expirationTtl: ttlSeconds } : {});
    return;
  }
  memory.set(key, value);
}

function mergeSection(base, patch) {
  // A plain value (the chat language, for one) is stored as it is; spreading a
  // string would turn "ar" into {0:"a",1:"r"}.
  if (base === null || typeof base !== "object" || Array.isArray(base)) {
    return patch === undefined ? base : patch;
  }
  const out = { ...base };
  for (const [k, v] of Object.entries(patch || {})) {
    out[k] = v;
  }
  return out;
}

// The cron runs eleven sweeps a minute and eight of them read the settings of
// every known chat, which is most of the Worker's KV reads in a quiet hour. The
// free plan allows 100,000 reads a day, so the stored record is kept for a
// minute: a setting an admin changes still lands at once, because saveSettings
// drops the copy it just wrote.
const storedMemo = new Map(); // chatId -> { at, raw }
const STORED_MEMO_MS = 60 * 1000;

async function storedSettings(env, chatId) {
  const key = String(chatId);
  const hit = storedMemo.get(key);
  const now = Date.now();
  if (hit && now - hit.at < STORED_MEMO_MS) return hit.raw;
  const raw = (await kvGet(env, `g:${key}`)) || {};
  storedMemo.set(key, { at: now, raw });
  return raw;
}

export async function getSettings(env, chatId) {
  const stored = await storedSettings(env, chatId);
  const merged = {};
  for (const [section, defaults] of Object.entries(DEFAULT_SETTINGS)) {
    merged[section] = mergeSection(defaults, stored[section]);
  }
  // The captcha ships off: new members were being removed before they said
  // hello. Turn it off once in every chat that still had it on, and remember.
  if (merged.captcha && merged.captcha.enabled && !merged.captcha.offByDefault) {
    merged.captcha.enabled = false;
    merged.captcha.offByDefault = true;
    await kvPut(env, `g:${chatId}`, { ...stored, captcha: merged.captcha }, SETTINGS_TTL);
    storedMemo.set(String(chatId), { at: Date.now(), raw: { ...stored, captcha: merged.captcha } });
  }
  return merged;
}

export async function saveSettings(env, chatId, patch) {
  const current = await getSettings(env, chatId);
  const next = { ...current };
  for (const [section, values] of Object.entries(patch || {})) {
    if (next[section] && typeof next[section] === "object" && !Array.isArray(next[section])) {
      next[section] = mergeSection(next[section], values);
    } else {
      next[section] = values;
    }
  }
  await kvPut(env, `g:${chatId}`, next, SETTINGS_TTL);
  storedMemo.delete(String(chatId));
  await indexAdd(env, `g:${chatId}`);
  return next;
}

// A warning record keeps one entry per warning so an admin can see what each
// one was for and when. Old records only held a count; they are read as that
// many entries so nothing is lost.
async function strikeRecord(env, chatId, userId) {
  const record = await kvGet(env, `w:${chatId}:${userId}`);
  return record && typeof record === "object" ? record : { count: 0, items: [] };
}

function freshStrikes(record, expireDays) {
  let items = Array.isArray(record.items) ? record.items.slice() : [];
  if (!items.length && Number(record.count) > 0) {
    items = Array.from({ length: Number(record.count) }, () => ({ at: Number(record.at) || 0, reason: "" }));
  }
  if (expireDays > 0) {
    const cutoff = Date.now() - expireDays * DAY * 1000;
    items = items.filter((item) => Number(item.at || 0) >= cutoff);
  }
  return items;
}

export async function getStrikes(env, chatId, userId, expireDays = 0) {
  return freshStrikes(await strikeRecord(env, chatId, userId), expireDays).length;
}

export async function getStrikeList(env, chatId, userId, expireDays = 0) {
  return freshStrikes(await strikeRecord(env, chatId, userId), expireDays);
}

export async function addStrike(env, chatId, userId, reason = "", expireDays = 0) {
  const items = freshStrikes(await strikeRecord(env, chatId, userId), expireDays);
  items.push({ at: Date.now(), reason: String(reason || "").slice(0, 120) });
  await kvPut(env, `w:${chatId}:${userId}`, { count: items.length, at: Date.now(), items }, SETTINGS_TTL);
  return items.length;
}

export async function clearStrikes(env, chatId, userId) {
  await kvPut(env, `w:${chatId}:${userId}`, { count: 0, at: Date.now(), items: [] }, SETTINGS_TTL);
  return 0;
}

// --- message log for /summary ------------------------------------------------

function logKey(chatId) {
  return `log:${chatId}`;
}

function mergeLogs(a, b) {
  const seen = new Set();
  const out = [];
  for (const entry of [...a, ...b]) {
    if (!entry || typeof entry.text !== "string") continue;
    const id = `${entry.ts}|${entry.userId || ""}|${entry.text.slice(0, 40)}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(entry);
  }
  out.sort((x, y) => (x.ts || 0) - (y.ts || 0));
  return out.slice(-LOG_LIMIT);
}

export async function appendLog(env, chatId, entry) {
  const id = String(chatId);
  const current = logMemory.get(id) || [];
  current.push(entry);
  logMemory.set(id, current.slice(-LOG_LIMIT));

  const counter = (logCounter.get(id) || 0) + 1;
  logCounter.set(id, counter);
  // Batch KV writes: one flush every twenty-five messages keeps us inside the
  // free tier. The log only feeds /summary, so losing the last few entries to an
  // eviction costs nothing anyone would notice.
  if (counter % 25 === 0) {
    const stored = (await kvGet(env, logKey(id))) || [];
    await kvPut(env, logKey(id), mergeLogs(stored, logMemory.get(id) || []), LOG_TTL);
  }
}

export async function readLog(env, chatId, limit = 100) {
  const id = String(chatId);
  const stored = (await kvGet(env, logKey(id))) || [];
  const merged = mergeLogs(stored, logMemory.get(id) || []);
  return merged.slice(-limit);
}

export async function clearLog(env, chatId) {
  const id = String(chatId);
  logMemory.set(id, []);
  logCounter.set(id, 0);
  await kvPut(env, logKey(id), [], LOG_TTL);
}

// --- webhook deduplication ---------------------------------------------------

export async function markOnce(env, id, ttlSeconds = 600) {
  const key = `seen:${id}`;
  // Memory only, on purpose. A KV write per update costs 1,000 writes a day,
  // which is one busy morning in a real group; a duplicate update that lands
  // on a different isolate may be handled twice, and a rare double reply is a
  // far smaller problem than a bot that stops answering at 1,000 messages.
  const now = Date.now();
  for (const [oldKey, at] of seenMemory) {
    if (now - at > ttlSeconds * 1000) seenMemory.delete(oldKey);
  }
  if (seenMemory.has(key)) return false;
  seenMemory.set(key, now);
  return true;
}

// --- admin lookups -----------------------------------------------------------

export async function getMember(env, chatId, userId, getChatMember) {
  const key = `${chatId}:${userId}`;
  const hit = adminCache.get(key);
  const now = Date.now();
  if (hit && hit.exp > now) return hit.member;
  try {
    const member = await getChatMember(env, chatId, userId);
    adminCache.set(key, { member, exp: now + ADMIN_TTL_MS });
    return member;
  } catch {
    return null;
  }
}

export function isAdminMember(member) {
  if (!member) return false;
  return member.status === "creator" || member.status === "administrator";
}

export function invalidateMember(chatId, userId) {
  adminCache.delete(`${chatId}:${userId}`);
}

export function resetRuntimeCaches() {
  memory.clear();
  logMemory.clear();
  logCounter.clear();
  adminCache.clear();
  seenMemory.clear();
}
