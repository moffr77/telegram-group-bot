// Utility commands: pure code, free no-key APIs, and small KV-backed tools.
// Every string a user reads comes from i18n-tools.js, keyed by the chat language.

import { cacheBegin, cached } from "./cache.js";
import { tt } from "./i18n-tools.js";

export const TOOL_WORDS = new Set([
  "json", "base64", "pass", "color", "calc", "convert", "timezone", "qr",
  "define", "synonym", "wiki", "fact", "quote", "ip", "rdap", "ping", "status",
  "todo", "timer", "pomodoro", "encrypt", "decrypt", "unshort",
]);

const UA = { "user-agent": "AstraeaBot/1.0 (+telegram)" };

function esc(text) {
  return String(text == null ? "" : text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

async function getJson(url, timeoutMs = 9000) {
  // Every JSON tool in this file reads through the cache: the second ask for
  // the same city or the same repo is a KV read, not another free-tier request.
  return cached(url, async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { headers: UA, signal: controller.signal });
      if (!res.ok) throw new Error(`http ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  });
}

function num(value) {
  if (!Number.isFinite(value)) return "not a number";
  const rounded = Math.abs(value) < 1e-12 ? 0 : Number(value.toPrecision(12));
  if (Number.isInteger(rounded)) return String(rounded);
  return String(rounded);
}

// ---------- calculator ----------

function tokenize(src) {
  const tokens = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      let j = i;
      while (j < src.length && /[0-9._]/.test(src[j])) j += 1;
      const raw = src.slice(i, j).replace(/_/g, "");
      const value = Number(raw);
      if (!Number.isFinite(value)) throw new Error("bad number");
      tokens.push({ type: "num", value });
      i = j;
      continue;
    }
    if (/[a-zA-Z]/.test(ch)) {
      let j = i;
      while (j < src.length && /[a-zA-Z0-9]/.test(src[j])) j += 1;
      tokens.push({ type: "name", value: src.slice(i, j).toLowerCase() });
      i = j;
      continue;
    }
    if ("+-*/%^(),".includes(ch)) {
      tokens.push({ type: "op", value: ch });
      i += 1;
      continue;
    }
    if (ch === "×") {
      tokens.push({ type: "op", value: "*" });
      i += 1;
      continue;
    }
    if (ch === "÷") {
      tokens.push({ type: "op", value: "/" });
      i += 1;
      continue;
    }
    throw new Error("unexpected character");
  }
  return tokens;
}

const CONSTANTS = { pi: Math.PI, e: Math.E, tau: Math.PI * 2 };
const FUNCS = {
  sqrt: Math.sqrt,
  cbrt: Math.cbrt,
  abs: Math.abs,
  round: Math.round,
  floor: Math.floor,
  ceil: Math.ceil,
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  asin: Math.asin,
  acos: Math.acos,
  atan: Math.atan,
  ln: Math.log,
  log: Math.log10,
  log10: Math.log10,
  exp: Math.exp,
  sign: Math.sign,
  fact: (n) => {
    if (n < 0 || n > 170 || !Number.isInteger(n)) throw new Error("bad factorial");
    let out = 1;
    for (let k = 2; k <= n; k += 1) out *= k;
    return out;
  },
};

function evaluate(src) {
  const tokens = tokenize(src);
  let pos = 0;

  const peek = () => tokens[pos];
  const eat = (value) => {
    const token = tokens[pos];
    if (!token || token.value !== value) throw new Error(`expected ${value}`);
    pos += 1;
    return token;
  };

  function parseExpression() {
    let left = parseTerm();
    while (peek() && peek().type === "op" && (peek().value === "+" || peek().value === "-")) {
      const op = tokens[pos].value;
      pos += 1;
      const right = parseTerm();
      left = op === "+" ? left + right : left - right;
    }
    return left;
  }

  function parseTerm() {
    let left = parsePower();
    while (peek() && peek().type === "op" && (peek().value === "*" || peek().value === "/" || peek().value === "%")) {
      const op = tokens[pos].value;
      pos += 1;
      const right = parsePower();
      if (op === "*") left *= right;
      else if (op === "/") {
        if (right === 0) throw new Error("divide by zero");
        left /= right;
      } else {
        if (right === 0) throw new Error("divide by zero");
        left %= right;
      }
    }
    return left;
  }

  function parsePower() {
    const base = parseUnary();
    if (peek() && peek().type === "op" && peek().value === "^") {
      pos += 1;
      return base ** parsePower();
    }
    return base;
  }

  function parseUnary() {
    const token = peek();
    if (token && token.type === "op" && (token.value === "-" || token.value === "+")) {
      pos += 1;
      const value = parseUnary();
      return token.value === "-" ? -value : value;
    }
    return parseAtom();
  }

  function parseAtom() {
    const token = peek();
    if (!token) throw new Error("missing value");
    if (token.type === "num") {
      pos += 1;
      return token.value;
    }
    if (token.type === "name") {
      pos += 1;
      if (peek() && peek().type === "op" && peek().value === "(") {
        eat("(");
        const value = parseExpression();
        eat(")");
        const fn = FUNCS[token.value];
        if (!fn) throw new Error(`unknown function ${token.value}`);
        return fn(value);
      }
      if (CONSTANTS[token.value] != null) return CONSTANTS[token.value];
      throw new Error(`unknown name ${token.value}`);
    }
    if (token.value === "(") {
      eat("(");
      const value = parseExpression();
      eat(")");
      return value;
    }
    throw new Error("unexpected token");
  }

  const result = parseExpression();
  if (pos !== tokens.length) throw new Error("trailing input");
  return result;
}

// ---------- units ----------

const UNITS = {
  length: { mm: 0.001, cm: 0.01, m: 1, km: 1000, in: 0.0254, ft: 0.3048, yd: 0.9144, mi: 1609.344, mile: 1609.344, miles: 1609.344 },
  mass: { mg: 0.001, g: 1, kg: 1000, ton: 1e6, t: 1e6, oz: 28.349523125, lb: 453.59237, lbs: 453.59237 },
  volume: { ml: 0.001, l: 1, liter: 1, litre: 1, gal: 3.785411784, cup: 0.2365882365 },
  data: { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3, tb: 1024 ** 4 },
  speed: { ms: 1, kmh: 1 / 3.6, kph: 1 / 3.6, mph: 0.44704 },
  time: { s: 1, sec: 1, min: 60, h: 3600, d: 86400, day: 86400, week: 604800 },
};

const CURRENCIES = [
  "USD", "EUR", "GBP", "EGP", "SAR", "AED", "KWD", "QAR", "BHD", "OMR", "JOD", "TRY",
  "CAD", "AUD", "JPY", "CNY", "INR", "PKR", "BDT", "IDR", "MYR", "SGD", "RUB", "UAH",
  "BRL", "MXN", "ZAR", "NGN", "KES", "CHF", "SEK", "NOK", "DKK", "PLN", "CZK", "HKD",
  "KRW", "THB", "PHP", "VND", "ILS", "MAD", "TND", "DZD", "IQD", "LBP",
];

function convertUnits(value, from, to) {
  const f = from.toLowerCase();
  const t = to.toLowerCase();
  if ((f === "c" || f === "f" || f === "k") && (t === "c" || t === "f" || t === "k")) {
    const celsius = f === "c" ? value : f === "f" ? ((value - 32) * 5) / 9 : value - 273.15;
    const out = t === "c" ? celsius : t === "f" ? (celsius * 9) / 5 + 32 : celsius + 273.15;
    return out;
  }
  for (const table of Object.values(UNITS)) {
    if (table[f] != null && table[t] != null) return (value * table[f]) / table[t];
  }
  return null;
}

// ---------- places ----------

const PLACES = {
  cairo: "Africa/Cairo", القاهرة: "Africa/Cairo", مصر: "Africa/Cairo",
  alexandria: "Africa/Cairo", اسكندرية: "Africa/Cairo", الإسكندرية: "Africa/Cairo",
  giza: "Africa/Cairo", الجيزة: "Africa/Cairo",
  riyadh: "Asia/Riyadh", الرياض: "Asia/Riyadh",
  jeddah: "Asia/Riyadh", جدة: "Asia/Riyadh",
  dubai: "Asia/Dubai", دبي: "Asia/Dubai", "abu dhabi": "Asia/Dubai",
  doha: "Asia/Qatar", الدوحة: "Asia/Qatar",
  kuwait: "Asia/Kuwait", الكويت: "Asia/Kuwait",
  manama: "Asia/Bahrain", muscat: "Asia/Muscat", مسقط: "Asia/Muscat",
  amman: "Asia/Amman", عمان: "Asia/Amman",
  beirut: "Asia/Beirut", بيروت: "Asia/Beirut",
  baghdad: "Asia/Baghdad", بغداد: "Asia/Baghdad",
  damascus: "Asia/Damascus", دمشق: "Asia/Damascus",
  khartoum: "Africa/Khartoum", الخرطوم: "Africa/Khartoum",
  casablanca: "Africa/Casablanca", "الدار البيضاء": "Africa/Casablanca",
  rabat: "Africa/Casablanca", tunis: "Africa/Tunis", تونس: "Africa/Tunis",
  algiers: "Africa/Algiers", الجزائر: "Africa/Algiers",
  tripoli: "Africa/Tripoli", طرابلس: "Africa/Tripoli",
  istanbul: "Europe/Istanbul", اسطنبول: "Europe/Istanbul", turkey: "Europe/Istanbul",
  london: "Europe/London", لندن: "Europe/London",
  paris: "Europe/Paris", باريس: "Europe/Paris",
  berlin: "Europe/Berlin", برلين: "Europe/Berlin",
  madrid: "Europe/Madrid", rome: "Europe/Rome", milan: "Europe/Rome",
  amsterdam: "Europe/Amsterdam", brussels: "Europe/Brussels", vienna: "Europe/Vienna",
  zurich: "Europe/Zurich", stockholm: "Europe/Stockholm", oslo: "Europe/Oslo",
  copenhagen: "Europe/Copenhagen", warsaw: "Europe/Warsaw", prague: "Europe/Prague",
  athens: "Europe/Athens", lisbon: "Europe/Lisbon", dublin: "Europe/Dublin",
  moscow: "Europe/Moscow", موسكو: "Europe/Moscow", kyiv: "Europe/Kyiv", kiev: "Europe/Kyiv",
  "new york": "America/New_York", nyc: "America/New_York", boston: "America/New_York",
  washington: "America/New_York", miami: "America/New_York", atlanta: "America/New_York",
  chicago: "America/Chicago", dallas: "America/Chicago", houston: "America/Chicago",
  denver: "America/Denver", phoenix: "America/Phoenix",
  "los angeles": "America/Los_Angeles", la: "America/Los_Angeles",
  "san francisco": "America/Los_Angeles", seattle: "America/Los_Angeles",
  toronto: "America/Toronto", vancouver: "America/Vancouver", montreal: "America/Toronto",
  "mexico city": "America/Mexico_City", bogota: "America/Bogota", lima: "America/Lima",
  "sao paulo": "America/Sao_Paulo", "rio de janeiro": "America/Sao_Paulo",
  "buenos aires": "America/Argentina/Buenos_Aires", santiago: "America/Santiago",
  lagos: "Africa/Lagos", abuja: "Africa/Lagos", accra: "Africa/Accra",
  nairobi: "Africa/Nairobi", "addis ababa": "Africa/Addis_Ababa",
  johannesburg: "Africa/Johannesburg", "cape town": "Africa/Johannesburg",
  karachi: "Asia/Karachi", lahore: "Asia/Karachi", islamabad: "Asia/Karachi",
  delhi: "Asia/Kolkata", mumbai: "Asia/Kolkata", bangalore: "Asia/Kolkata",
  chennai: "Asia/Kolkata", kolkata: "Asia/Kolkata", hyderabad: "Asia/Kolkata",
  dhaka: "Asia/Dhaka", kathmandu: "Asia/Kathmandu", colombo: "Asia/Colombo",
  jakarta: "Asia/Jakarta", "kuala lumpur": "Asia/Kuala_Lumpur", singapore: "Asia/Singapore",
  bangkok: "Asia/Bangkok", hanoi: "Asia/Bangkok", manila: "Asia/Manila",
  "hong kong": "Asia/Hong_Kong", shanghai: "Asia/Shanghai", beijing: "Asia/Shanghai",
  taipei: "Asia/Taipei", tokyo: "Asia/Tokyo", طوكيو: "Asia/Tokyo", osaka: "Asia/Tokyo",
  seoul: "Asia/Seoul", sydney: "Australia/Sydney", melbourne: "Australia/Melbourne",
  perth: "Australia/Perth", brisbane: "Australia/Brisbane", auckland: "Pacific/Auckland",
  honolulu: "Pacific/Honolulu",
};

function zoneFor(text) {
  const key = String(text || "").trim().toLowerCase();
  if (!key) return null;
  if (PLACES[key]) return PLACES[key];
  if (/^[a-z]+\/[a-z_]+$/i.test(key)) return text.trim();
  const first = key.split(",")[0].trim();
  return PLACES[first] || null;
}

// ---------- todo ----------

function todoKey(chatId, userId) {
  return `todo:${chatId}:${userId}`;
}

async function readTodo(env, chatId, userId) {
  if (!env.STATE) return [];
  try {
    const raw = await env.STATE.get(todoKey(chatId, userId));
    const list = JSON.parse(raw || "[]");
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

async function writeTodo(env, chatId, userId, list) {
  if (!env.STATE) return;
  await env.STATE.put(todoKey(chatId, userId), JSON.stringify(list.slice(0, 25)), { expirationTtl: 120 * 86400 });
}

function todoListText(list, lang) {
  if (!list.length) return tt(lang, "todo_empty");
  const lines = list.map((item, index) => `${index + 1}. ${item.done ? "✅" : "⬜"} ${esc(item.t)}`);
  return `${tt(lang, "todo_head")}\n${lines.join("\n")}`;
}

// ---------- main ----------

export async function runTool(name, args, opts = {}) {
  cacheBegin(opts.env || {});
  const lang = opts.lang || "en";
  const env = opts.env || {};
  const chatId = opts.chatId;
  const userId = opts.userId;
  const replyText = opts.replyText || "";
  const raw = String(args || "").trim();
  const input = raw || replyText.trim();

  if (name === "json") {
    if (!input) return { text: tt(lang, "need") };
    try {
      const parsed = JSON.parse(input);
      const pretty = JSON.stringify(parsed, null, 2);
      return { html: true, text: `<pre>${esc(pretty.slice(0, 3200))}</pre>` };
    } catch (err) {
      return { text: tt(lang, "invalid", { msg: String((err && err.message) || "?").slice(0, 120) }) };
    }
  }

  if (name === "base64") {
    if (!input) return { text: tt(lang, "need") };
    const decode = /^(?:d|dec|decode)\s+([\s\S]+)$/i.exec(raw);
    if (decode) {
      try {
        const bin = atob(decode[1].replace(/\s+/g, ""));
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
        const text = new TextDecoder().decode(bytes);
        return { html: true, text: `<pre>${esc(text.slice(0, 3000))}</pre>` };
      } catch {
        return { text: tt(lang, "bad") };
      }
    }
    if (raw.length > 2000) return { text: tt(lang, "bad") };
    const bytes = new TextEncoder().encode(raw);
    let bin = "";
    for (const byte of bytes) bin += String.fromCharCode(byte);
    return { html: true, text: `<pre>${esc(btoa(bin))}</pre>` };
  }

  if (name === "pass") {
    const asked = Number((raw.match(/\d+/) || [])[0] || 16);
    const length = Math.min(64, Math.max(8, asked || 16));
    const sets = ["abcdefghijkmnopqrstuvwxyz", "ABCDEFGHJKLMNPQRSTUVWXYZ", "23456789", "!@#$%^&*-_=+?"];
    const all = sets.join("");
    const out = [];
    const rand = (max) => {
      const buf = new Uint32Array(1);
      crypto.getRandomValues(buf);
      return buf[0] % max;
    };
    for (const set of sets) out.push(set[rand(set.length)]);
    while (out.length < length) out.push(all[rand(all.length)]);
    for (let i = out.length - 1; i > 0; i -= 1) {
      const j = rand(i + 1);
      const tmp = out[i];
      out[i] = out[j];
      out[j] = tmp;
    }
    return { html: true, text: `${tt(lang, "pass", { n: length })}\n<pre>${esc(out.join(""))}</pre>` };
  }

  if (name === "color") {
    let hex = raw.replace(/^#/, "");
    const rgbMatch = /^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/i.exec(raw);
    if (rgbMatch) {
      hex = rgbMatch.slice(1, 4).map((part) => Number(part).toString(16).padStart(2, "0")).join("");
    }
    if (!/^[0-9a-f]{3}$|^[0-9a-f]{6}$/i.test(hex)) {
      const buf = new Uint32Array(1);
      crypto.getRandomValues(buf);
      hex = (buf[0] % 0xffffff).toString(16).padStart(6, "0");
    }
    if (hex.length === 3) hex = hex.split("").map((c) => c + c).join("");
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    const max = Math.max(r, g, b) / 255;
    const min = Math.min(r, g, b) / 255;
    const l = (max + min) / 2;
    const d = max - min;
    const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
    let h = 0;
    if (d !== 0) {
      const rn = r / 255;
      const gn = g / 255;
      const bn = b / 255;
      if (max === rn) h = ((gn - bn) / d) % 6;
      else if (max === gn) h = (bn - rn) / d + 2;
      else h = (rn - gn) / d + 4;
      h *= 60;
      if (h < 0) h += 360;
    }
    const shade = (factor) => {
      const mix = (channel) => Math.max(0, Math.min(255, Math.round(factor > 1 ? channel + (255 - channel) * (factor - 1) : channel * factor)));
      return `#${[mix(r), mix(g), mix(b)].map((v) => v.toString(16).padStart(2, "0")).join("").toUpperCase()}`;
    };
    const palette = [1.6, 1.25, 1, 0.75, 0.5].map(shade).join("  ");
    return {
      html: true,
      text: `<b>#${hex.toUpperCase()}</b>\nRGB: ${r}, ${g}, ${b}\nHSL: ${Math.round(h)}, ${Math.round(s * 100)}%, ${Math.round(l * 100)}%\n\n<code>${palette}</code>`,
    };
  }

  if (name === "calc") {
    const expr = input.replace(/[=?]/g, " ").trim();
    if (!expr) return { text: tt(lang, "need") };
    if (expr.length > 300) return { text: tt(lang, "bad") };
    try {
      const value = evaluate(expr);
      if (!Number.isFinite(value)) return { text: tt(lang, "bad") };
      return { text: tt(lang, "calc", { v: num(value) }) };
    } catch {
      return { text: tt(lang, "bad") };
    }
  }

  if (name === "convert") {
    const match =
      /^(-?\d+(?:\.\d+)?)\s*([A-Za-z°$/]+)\s*(?:to|>|in|→)\s*([A-Za-z°$/]+)$/i.exec(input) ||
      /^(-?\d+(?:\.\d+)?)\s+([A-Za-z°$/]+)\s+([A-Za-z°$/]+)$/i.exec(input);
    if (!match) return { text: tt(lang, "need") };
    const value = Number(match[1]);
    const from = match[2].replace(/°/g, "");
    const to = match[3].replace(/°/g, "");
    const unit = convertUnits(value, from, to);
    if (unit != null) {
      return { text: tt(lang, "conv", { a: num(value), from: from.toUpperCase(), b: num(unit), to: to.toUpperCase() }) };
    }
    const fromCode = from.toUpperCase();
    const toCode = to.toUpperCase();
    if (CURRENCIES.includes(fromCode) && CURRENCIES.includes(toCode)) {
      try {
        const data = await getJson(`https://open.er-api.com/v6/latest/${encodeURIComponent(fromCode)}`);
        const rate = data && data.rates ? data.rates[toCode] : null;
        if (rate == null) return { text: tt(lang, "none") };
        return { text: tt(lang, "conv", { a: num(value), from: fromCode, b: num(value * rate), to: toCode }) };
      } catch {
        return { text: tt(lang, "fail") };
      }
    }
    return { text: tt(lang, "bad") };
  }

  if (name === "timezone") {
    const place = input || "Cairo";
    const zone = zoneFor(place);
    if (!zone) return { text: tt(lang, "tz_unknown") };
    try {
      const time = new Intl.DateTimeFormat("en-GB", {
        timeZone: zone,
        weekday: "short",
        day: "2-digit",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }).format(new Date());
      const label = place.replace(/\b\w/g, (c) => c.toUpperCase());
      return { text: tt(lang, "tz", { place: label, time: `${time} (${zone})` }) };
    } catch {
      return { text: tt(lang, "tz_unknown") };
    }
  }

  if (name === "qr") {
    if (!input) return { text: tt(lang, "need") };
    const data = encodeURIComponent(input.slice(0, 900));
    return {
      photo: `https://api.qrserver.com/v1/create-qr-code/?size=600x600&margin=16&data=${data}`,
      caption: tt(lang, "qr_cap", { text: input.slice(0, 60) }),
    };
  }

  if (name === "encrypt" || name === "decrypt") {
    // AES-GCM with a key derived from a passphrase. No service involved, so it
    // works with no key and costs nothing. Casual privacy, not a vault: the
    // passphrase is the whole secret, and it has to travel some other way.
    const parts = String(input || "").split("|").map((piece) => piece.trim());
    const body = parts[0] || "";
    const secret = parts[1] || "";
    if (!body) return { text: "Give me the text. Format: encrypt your text | passphrase" };
    const enc = new TextEncoder();
    const digest = await crypto.subtle.digest("SHA-256", enc.encode(secret || "astraea-open"));
    const key = await crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
    if (name === "encrypt") {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(body)));
      const b64 = (bytes) => btoa(String.fromCharCode(...bytes));
      return {
        text: `<b>🔒 Encrypted</b>\n<code>${b64(iv)}.${b64(sealed)}</code>\n${secret ? "Send it with the passphrase separately." : "No passphrase given, so anyone can undo it with: decrypt <text>"}`,
      };
    }
    const [ivPart, dataPart] = body.split(".");
    if (!ivPart || !dataPart) return { text: "That does not look like an encrypted line. Format: decrypt <text> | passphrase" };
    try {
      const iv = Uint8Array.from(atob(ivPart), (c) => c.charCodeAt(0));
      const data = Uint8Array.from(atob(dataPart), (c) => c.charCodeAt(0));
      const opened = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, data);
      return { text: `<b>🔓 Decrypted</b>\n${esc(new TextDecoder().decode(opened))}` };
    } catch {
      return { text: "Wrong passphrase, or the text was cut short." };
    }
  }

  if (name === "unshort") {
    if (!/^https?:\/\//i.test(String(input || "").trim())) return { text: "Give me a link starting with http or https." };
    let current = String(input).trim();
    const hops = [];
    for (let i = 0; i < 6; i += 1) {
      let res;
      try {
        res = await fetch(current, { method: "GET", redirect: "manual", headers: UA });
      } catch {
        break;
      }
      const location = res.headers.get("location");
      if (!location || res.status < 300 || res.status >= 400) break;
      hops.push(current);
      current = new URL(location, current).toString();
    }
    if (!hops.length) return { text: `That link does not redirect anywhere.\n${esc(current)}` };
    return { text: `<b>🔗 Real destination</b>\n${esc(current)}\n\nHops: ${hops.length}` };
  }

  if (name === "define" || name === "synonym") {
    if (!input) return { text: tt(lang, "need") };
    const word = input.split(/\s+/)[0].replace(/[^A-Za-z'-]/g, "");
    if (!word) return { text: tt(lang, "bad") };
    try {
      const data = await getJson(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(word)}`);
      const entry = Array.isArray(data) ? data[0] : null;
      if (!entry) return { text: tt(lang, "none") };
      if (name === "synonym") {
        const found = [];
        for (const meaning of entry.meanings || []) {
          for (const def of meaning.definitions || []) {
            for (const syn of def.synonyms || []) {
              if (!found.includes(syn)) found.push(syn);
            }
          }
          for (const syn of meaning.synonyms || []) {
            if (!found.includes(syn)) found.push(syn);
          }
        }
        // Keep the list clean for a group: no adult words ride along.
        const blocked = ["orgasmic", "sexual", "sex", "erotic", "porn", "nude", "naked", "sexy", "horny", "aroused"];
        const clean = found.filter((word) => !blocked.includes(word.toLowerCase()));
        if (!clean.length) return { text: tt(lang, "none") };
        return { text: tt(lang, "syn", { word, list: clean.slice(0, 14).join(", ") }) };
      }
      const meaning = (entry.meanings || [])[0];
      if (!meaning) return { text: tt(lang, "none") };
      const def = (meaning.definitions || [])[0];
      const phonetic = entry.phonetic || ((entry.phonetics || [])[0] || {}).text || "";
      return {
        text: tt(lang, "def", {
          word: `${word}${phonetic ? ` ${phonetic}` : ""}`,
          pos: meaning.partOfSpeech ? ` (${meaning.partOfSpeech})` : "",
          text: (def && def.definition) || "",
        }),
      };
    } catch {
      return { text: tt(lang, "fail") };
    }
  }

  if (name === "wiki") {
    if (!input) return { text: tt(lang, "need") };
    const host = lang === "ar" ? "ar" : lang;
    const known = ["ar", "es", "fr", "de", "pt", "ru", "tr", "hi", "id"];
    const site = known.includes(host) ? `${host}.wikipedia.org` : "en.wikipedia.org";
    try {
      const data = await getJson(`https://${site}/api/rest_v1/page/summary/${encodeURIComponent(input)}`);
      if (!data || !data.extract) return { text: tt(lang, "none") };
      const url = (data.content_urls && data.content_urls.desktop && data.content_urls.desktop.page) || `https://${site}/wiki/${encodeURIComponent(input)}`;
      return {
        html: true,
        text: tt(lang, "wiki", { title: `<b>${esc(data.title || input)}</b>`, extract: esc(data.extract.slice(0, 900)), url }),
      };
    } catch {
      return { text: tt(lang, "none") };
    }
  }

  if (name === "fact") {
    try {
      const data = await getJson("https://uselessfacts.jsph.pl/api/v2/facts/random?language=en");
      if (!data || !data.text) return { text: tt(lang, "none") };
      return { text: tt(lang, "fact", { text: data.text.slice(0, 600) }) };
    } catch {
      return { text: tt(lang, "fail") };
    }
  }

  if (name === "quote") {
    try {
      const data = await getJson("https://zenquotes.io/api/random");
      const first = Array.isArray(data) ? data[0] : null;
      if (!first || !first.q) throw new Error("empty");
      return { text: tt(lang, "quote", { text: first.q, author: first.a || "?" }) };
    } catch {
      try {
        const data = await getJson("https://api.quotable.io/random");
        if (!data || !data.content) return { text: tt(lang, "none") };
        return { text: tt(lang, "quote", { text: data.content, author: data.author || "?" }) };
      } catch {
        return { text: tt(lang, "fail") };
      }
    }
  }

  if (name === "ip") {
    const target = input.split(/\s+/)[0] || "";
    try {
      const url = `http://ip-api.com/json/${encodeURIComponent(target)}?fields=status,message,country,city,isp,org,query`;
      const data = await getJson(url);
      if (!data || data.status !== "success") return { text: tt(lang, "none") };
      return {
        text: tt(lang, "ip", {
          ip: data.query,
          country: data.country || "?",
          city: data.city ? `, ${data.city}` : "",
          isp: data.isp || data.org || "",
        }),
      };
    } catch {
      return { text: tt(lang, "fail") };
    }
  }

  if (name === "rdap") {
    const domain = (input.split(/\s+/)[0] || "").replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
    if (!domain.includes(".")) return { text: tt(lang, "need") };
    try {
      const data = await getJson(`https://rdap.org/domain/${encodeURIComponent(domain)}`);
      const registrarEntity = (data.entities || []).find((entity) => (entity.roles || []).includes("registrar"));
      let registrar = "";
      if (registrarEntity) {
        const vcard = (registrarEntity.vcardArray || [])[1] || [];
        const fn = vcard.find((row) => row[0] === "fn");
        registrar = (fn && fn[3]) || registrarEntity.handle || "";
      }
      const events = data.events || [];
      const find = (action) => {
        const hit = events.find((event) => event.eventAction === action);
        return hit && hit.eventDate ? String(hit.eventDate).slice(0, 10) : "";
      };
      return {
        text: tt(lang, "rdap", {
          domain: data.ldhName || domain,
          registrar: registrar || "?",
          created: find("registration") || "?",
          expires: find("expiration") || "?",
          status: (data.status || []).slice(0, 3).join(", ") || "?",
        }),
      };
    } catch {
      return { text: tt(lang, "none") };
    }
  }

  if (name === "ping") {
    const started = Date.now();
    if (env.STATE) await env.STATE.get("ping:probe").catch(() => null);
    return { text: tt(lang, "ping", { ms: Date.now() - started }) };
  }

  if (name === "status") {
    const started = Date.now();
    let kvOk = false;
    if (env.STATE) {
      await env.STATE.get("ping:probe").catch(() => null);
      kvOk = true;
    }
    const latency = Date.now() - started;
    const line = `${kvOk ? "KV: ok" : "KV: missing"} · ${env.AI ? "AI: on" : "AI: off"}`;
    return { text: `${tt(lang, "status", { chat: chatId, lang, ms: latency })}\n${line}` };
  }

  if (name === "todo") {
    if (!env.STATE) return { text: tt(lang, "fail") };
    const list = await readTodo(env, chatId, userId);
    const sub = (raw.match(/^([a-z]+)\b/i) || [])[1] || "";
    const rest = raw.replace(/^[a-z]+\b/i, "").trim();
    const action = sub.toLowerCase();
    if (!action || action === "list" || action === "show") {
      return { html: true, text: todoListText(list, lang) };
    }
    if (action === "add") {
      if (!rest) return { text: tt(lang, "need") };
      if (list.length >= 25) return { text: tt(lang, "bad") };
      list.push({ t: rest.slice(0, 140), done: false, at: Date.now() });
      await writeTodo(env, chatId, userId, list);
      return { html: true, text: `${tt(lang, "todo_added")}\n\n${todoListText(list, lang)}` };
    }
    if (action === "done" || action === "del" || action === "delete" || action === "remove") {
      const index = Number((rest.match(/\d+/) || [])[0] || 0) - 1;
      if (!(index >= 0 && index < list.length)) return { text: tt(lang, "todo_missing", { n: rest || "?" }) };
      if (action === "done") list[index].done = true;
      else list.splice(index, 1);
      await writeTodo(env, chatId, userId, list);
      if (action === "done") return { html: true, text: `${tt(lang, "todo_done")}\n\n${todoListText(list, lang)}` };
      return { html: true, text: todoListText(list, lang) };
    }
    if (action === "clear" || action === "reset") {
      await writeTodo(env, chatId, userId, []);
      return { text: tt(lang, "todo_cleared") };
    }
    return { html: true, text: todoListText(list, lang) };
  }

  if (name === "timer" || name === "pomodoro") {
    if (!env.STATE) return { text: tt(lang, "fail") };
    let minutes = 25;
    if (name === "timer") {
      const match = /(\d{1,4})\s*(m|min|h)?/i.exec(raw);
      if (!match) return { text: tt(lang, "need") };
      minutes = Math.min(1440, Math.max(1, Number(match[1]) * (/h/i.test(match[2] || "") ? 60 : 1)));
    }
    const due = Date.now() + minutes * 60000;
    const key = `rem:${chatId}:${due}:t${Math.floor(Math.random() * 1e6)}`;
    const text = name === "pomodoro" ? `Pomodoro done: ${minutes} minutes. Take 5.` : `Timer: ${minutes} minutes are up.`;
    await env.STATE.put(key, JSON.stringify({ chatId, due, text, by: opts.by || "" }), {
      expirationTtl: minutes * 60 + 3600,
    });
    return { text: tt(lang, name === "pomodoro" ? "pomo" : "timer", { mins: minutes }) };
  }

  return null;
}
