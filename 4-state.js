// state.js
// Per-chat state (chosen model + short history) and webhook deduplication.
// Uses the KV namespace bound as STATE when it exists; otherwise an in-memory
// map that lives as long as the Worker isolate (fine for a personal bot).

const TTL_SECONDS = 60 * 60 * 24; // a day of history is plenty
const memory = new Map();
const seenMemory = new Map();

function key(chatId) {
  return `chat:${chatId}`;
}

function hasKv(env) {
  return Boolean(env && env.STATE && typeof env.STATE.get === "function");
}

const EMPTY = { model: "auto", history: [] };

export async function getChat(env, chatId) {
  if (hasKv(env)) {
    const raw = await env.STATE.get(key(chatId));
    if (!raw) return { ...EMPTY };
    try {
      const parsed = JSON.parse(raw);
      return {
        model: typeof parsed.model === "string" ? parsed.model : "auto",
        history: Array.isArray(parsed.history) ? parsed.history : [],
      };
    } catch {
      return { ...EMPTY };
    }
  }
  return memory.get(key(chatId)) || { ...EMPTY };
}

export async function setChat(env, chatId, value) {
  const next = {
    model: value.model || "auto",
    history: Array.isArray(value.history) ? value.history : [],
  };
  if (hasKv(env)) {
    await env.STATE.put(key(chatId), JSON.stringify(next), { expirationTtl: TTL_SECONDS });
    return next;
  }
  memory.set(key(chatId), next);
  return next;
}

export async function appendHistory(env, chatId, messages, maxMessages) {
  const state = await getChat(env, chatId);
  const merged = [...state.history, ...messages];
  const limit = Math.max(2, Number(maxMessages) || 8);
  const trimmed = merged.slice(-limit);
  return setChat(env, chatId, { ...state, history: trimmed });
}

export async function resetHistory(env, chatId) {
  const state = await getChat(env, chatId);
  return setChat(env, chatId, { model: state.model, history: [] });
}

// Returns true the first time a key is seen, false on a repeat.
// Telegram retries a webhook when it thinks the first delivery failed, so this
// keeps one update from producing two answers.
export async function markOnce(env, id, ttlSeconds = 600) {
  const k = `seen:${id}`;
  if (hasKv(env)) {
    const existing = await env.STATE.get(k);
    if (existing) return false;
    await env.STATE.put(k, "1", { expirationTtl: ttlSeconds });
    return true;
  }
  const now = Date.now();
  for (const [oldKey, at] of seenMemory) {
    if (now - at > ttlSeconds * 1000) seenMemory.delete(oldKey);
  }
  if (seenMemory.has(k)) return false;
  seenMemory.set(k, now);
  return true;
}
