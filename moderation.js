// moderation.js
// Spam and link detection plus the warn -> mute -> ban escalation.

const URL_PATTERN = /(https?:\/\/[^\s]+|\bwww\.[^\s]+|\bt\.me\/[^\s]+|\b[a-z0-9-]+\.(?:com|net|org|io|me|ly|co|info|xyz|link|site|online|app|dev|tv|shop|store|pro|club)\b[^\s]*)/gi;

const URL_ENTITY_TYPES = new Set(["url", "text_link"]);

export function extractLinks(message) {
  const found = new Set();
  const text = typeof message.text === "string" ? message.text : typeof message.caption === "string" ? message.caption : "";
  const entities = message.entities || message.caption_entities || [];

  for (const entity of entities) {
    if (!URL_ENTITY_TYPES.has(entity.type)) continue;
    if (entity.type === "text_link" && entity.url) {
      found.add(entity.url);
    } else if (entity.type === "url") {
      const slice = text.slice(entity.offset, entity.offset + entity.length);
      if (slice) found.add(slice);
    }
  }

  const matches = text.match(URL_PATTERN);
  if (matches) for (const m of matches) found.add(m);

  return [...found];
}

export function hostOf(url) {
  const cleaned = String(url).replace(/^https?:\/\//i, "").replace(/^www\./i, "");
  return cleaned.split(/[/?#]/)[0].toLowerCase();
}

export function isAllowedHost(url, allowDomains) {
  const host = hostOf(url);
  return (allowDomains || []).some((domain) => {
    const d = String(domain).toLowerCase().replace(/^www\./, "");
    return host === d || host.endsWith(`.${d}`);
  });
}

export function findBannedWord(text, words) {
  if (!text || !Array.isArray(words) || !words.length) return null;
  const lower = text.toLowerCase();
  for (const word of words) {
    const w = String(word).toLowerCase().trim();
    if (w && lower.includes(w)) return w;
  }
  return null;
}

// Per-isolate flood counters: chatId:userId -> timestamps
const floodBuckets = new Map();

export function noteMessageForFlood(chatId, userId, windowSeconds) {
  const key = `${chatId}:${userId}`;
  const now = Date.now();
  const windowMs = Math.max(1, windowSeconds) * 1000;
  const bucket = (floodBuckets.get(key) || []).filter((ts) => now - ts < windowMs);
  bucket.push(now);
  floodBuckets.set(key, bucket);
  if (floodBuckets.size > 2000) {
    for (const [k, v] of floodBuckets) {
      if (!v.length || now - v[v.length - 1] > 10 * 60 * 1000) floodBuckets.delete(k);
    }
  }
  return bucket.length;
}

export function resetFlood(chatId, userId) {
  floodBuckets.delete(`${chatId}:${userId}`);
}

/**
 * Turn a strike count into the action to take.
 * @returns {{action: 'warn'|'mute'|'ban', text: string}}
 */
export function escalationFor(strikes, escalation) {
  const banAfter = Number(escalation.banAfter) || 5;
  const muteAfter = Number(escalation.muteAfter) || 3;

  if (strikes >= banAfter) {
    return {
      action: "ban",
      text: `تم حظر العضو بعد ${strikes} مخالفة.`,
    };
  }
  if (strikes >= muteAfter) {
    return {
      action: "mute",
      text: `تم كتم العضو ${escalation.muteMinutes || 60} دقيقة بعد ${strikes} مخالفة.`,
    };
  }
  return {
    action: "warn",
    text: `تحذير ${strikes} من ${muteAfter - 1}: المخالفة الجاية هتكون كتم.`,
  };
}

export function displayName(user) {
  if (!user) return "عضو";
  const name = [user.first_name, user.last_name].filter(Boolean).join(" ").trim();
  return name || (user.username ? `@${user.username}` : String(user.id));
}

export function mention(user) {
  if (!user) return "";
  const name = displayName(user);
  return `<a href="tg://user?id=${user.id}">${escapeHtml(name)}</a>`;
}

export function escapeHtml(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
