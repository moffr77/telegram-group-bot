// i18n-extract.mjs
// Pulls user-visible English literals out of the source. Shared by the lint and
// by the translator, so both always agree on what counts as a string that has
// to be translated.

// Files scanned for user-visible text. providers.js is protocol plumbing
// (websocket headers, model ids, mime types) and ai.js is prompt text: neither
// is printed to a person, so neither belongs in the phrase table.
export const SOURCE_FILES = [
  "index.js",
  "toolkit.js",
  "toolkit-media.js",
  "telegram.js",
  "settings.js",
  "feeds.js",
  "moderation.js",
  "safety.js",
];

const SKIP = /^(https?:|[a-z]+:[a-z]|\/|\.|[A-Z_]+$|[a-z]+_[a-z_]+$|[\w.-]+@[\w.-]+$)/;

// A literal that already carries non-Latin script is a translation, not a gap.
const NON_LATIN = /[\u0400-\u04FF\u0590-\u05FF\u0600-\u06FF\u0900-\u097F\u0E00-\u0E7F\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]/;

const EN_STRONG = new Set(
  ("the and your you yours is are was were this that these those with from not have has will would can could should please sorry here there what when where who why how all any more only just also very about after before again into over under between our their they them we my me it its of to in on at by for do does did be been being if or but so than then up down out off no yes ok okay thanks thank hello hi hey wrong error try use set add remove list help menu back close done ready now soon today tomorrow name message group chat admin settings games pick send reply keep turn").split(" ")
);

export function stripNoise(line) {
  return String(line)
    .replace(/<[^>]*>/g, " ")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{2190}-\u{21FF}]/gu, " ")
    .replace(/[0-9]+([.,:][0-9]+)*/g, " ")
    .replace(/[^\p{L}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// A hex colour, a repo slug or a brand name is data, not a line to translate.
export function isDataToken(raw) {
  if (/^[0-9A-Fa-f]{6}$/.test(raw)) return true;
  // camelCase or a repo/brand slug is data. A plain capitalised word is not:
  // "Encrypted", "Hops" and "Real" are ordinary words that start a line.
  if (/[a-z][A-Z]/.test(raw)) return true;
  if (/^[A-Z]{2,6}$/.test(raw)) return true;
  if (/[\/@_]/.test(raw)) return true;
  return false;
}

// loose is for the audit, which looks at what the bot actually printed: there a
// single long English word is a label the user reads. The source scan stays
// strict, because plenty of single words in the code are settings values, not
// copy.
// An address, a path or a model id is data, never a line to translate.
const EMAIL_LIKE = /@[\w.-]+\.[a-z]{2,}/i;
// A log event id ("tts.served") and a custom HTTP header ("x-voice-path") are
// plumbing, never copy someone reads.
const LOG_EVENT = /^[a-z][a-z0-9]*(\.[a-z0-9_]+)+$/;
const HTTP_HEADER = /^x-[a-z0-9-]+$/i;
const PATH_LIKE = /^[a-z0-9@][\w./-]*\/[\w./-]+$/i;

export function needsTranslation(text, loose = false) {
  const raw = String(text);
  if (raw.length < 4) return false;
  if (SKIP.test(raw)) return false;
  // Not copy: the default passphrase used when someone encrypts with none.
  if (raw === "astraea-open") return false;
  if (!/[A-Za-z]{2}/.test(raw)) return false;
  if (EMAIL_LIKE.test(raw)) return false;
  if (PATH_LIKE.test(raw.trim())) return false;
  if (LOG_EVENT.test(raw) || HTTP_HEADER.test(raw)) return false;
  if (NON_LATIN.test(raw)) return false;
  // Pipe-separated data blobs (the periodic table) are content, not copy.
  if ((raw.match(/\|/g) || []).length >= 4) return false;
  const clean = stripNoise(raw);
  if (!clean) return false;
  const rawTokens = raw.replace(/<[^>]*>/g, " ").split(/\s+/).filter(Boolean);
  const dataWords = new Set(rawTokens.filter(isDataToken).map((w) => w.toLowerCase().replace(/[^\p{L}]/gu, "")));
  const tokens = clean.split(" ").filter((w) => w && !dataWords.has(w.toLowerCase()) && !isDataToken(w));
  if (!tokens.length) return false;
  const lower = tokens.map((w) => w.toLowerCase());
  if (lower.some((w) => EN_STRONG.has(w))) return true;
  if (lower.filter((w) => /^[a-z][a-z'-]{2,}$/.test(w)).length >= 2) return true;
  // One long word on its own is a label the user reads ("Encrypted", "Hops"),
  // unless it is a brand that reads the same everywhere.
  return loose && lower.length === 1 && lower[0].length >= 4 && !BRANDS.has(lower[0]);
}

// Names that stay as they are in every language.
const BRANDS = new Set([
  "github", "steam", "telegram", "youtube", "spotify", "google", "apple", "android",
  "twitter", "reddit", "discord", "netflix", "tiktok", "wikipedia", "openstreetmap",
  "astraea", "quiz", "scramble", "hangman", "wordchain", "pomodoro",
  "apple", "google", "amazon", "netflix", "nike", "adidas", "puma", "reebok", "coca-cola", "pepsi", "fanta", "sprite", "mcdonald's", "burger king", "kfc", "subway", "tesla", "bmw", "toyota", "ford", "iphone", "galaxy", "pixel", "xiaomi", "whatsapp", "signal", "viber", "playstation", "xbox", "nintendo", "steam", "starbucks", "costa", "dunkin", "meta", "snap", "tiktok", "twitter", "dove", "nivea", "axe", "lux", "spacex", "nasa", "boeing", "bing", "yahoo", "duckduckgo", "ebay", "aliexpress", "etsy", "disney+", "hulu", "prime video", "samsung", "dell", "lenovo", "blue origin", "tim hortons",
]);

// A small JS scanner: enough to find string and template literals, and to skip
// comments and regex literals without pulling in a parser.
export function extractLiterals(source) {
  const out = [];
  let i = 0;
  let line = 1;
  const n = source.length;
  let prevSignificant = "";
  while (i < n) {
    const ch = source[i];
    if (ch === "\n") {
      line += 1;
      i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      while (i < n && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") line += 1;
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === "/" && /[=(,:[!&|?{};+\-*%<>~^]/.test(prevSignificant) && source[i + 1] !== "/") {
      i += 1;
      let inClass = false;
      while (i < n) {
        const c = source[i];
        if (c === "\\") {
          i += 2;
          continue;
        }
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) break;
        else if (c === "\n") break;
        i += 1;
      }
      i += 1;
      prevSignificant = "/";
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      const startLine = line;
      let value = "";
      let templated = false;
      i += 1;
      while (i < n && source[i] !== quote) {
        const c = source[i];
        if (c === "\\") {
          const next = source[i + 1];
          if (next === "n") value += "\n";
          else if (next === "t") value += "\t";
          else value += next;
          i += 2;
          continue;
        }
        if (c === "\n") line += 1;
        if (quote === "`" && c === "$" && source[i + 1] === "{") {
          templated = true;
          value += "{n}";
          i += 2;
          let depth = 1;
          while (i < n && depth > 0) {
            if (source[i] === "{") depth += 1;
            else if (source[i] === "}") depth -= 1;
            else if (source[i] === "\n") line += 1;
            else if (source[i] === '"' || source[i] === "'" || source[i] === "`") {
              const q = source[i];
              i += 1;
              while (i < n && source[i] !== q) {
                if (source[i] === "\\") i += 1;
                i += 1;
              }
            }
            i += 1;
          }
          continue;
        }
        value += c;
        i += 1;
      }
      i += 1;
      out.push({ value, templated, line: startLine });
      prevSignificant = '"';
      continue;
    }
    if (!/\s/.test(ch)) prevSignificant = ch;
    i += 1;
  }
  return out;
}

// The table key: English text with every number folded to {n}, so one entry
// covers "42 minutes" and "7 minutes". Template holes are already {n}.
export function frameKey(text) {
  return String(text == null ? "" : text)
    .replace(/\d+(?:[.,:]\d+)*/g, "{n}")
    .replace(/\s+/g, " ")
    .trim();
}

// Collect every distinct user-visible literal in the source.
export function collectLiterals(fs, baseUrl) {
  const found = [];
  for (const file of SOURCE_FILES) {
    const url = new URL(`./${file}`, baseUrl);
    if (!fs.existsSync(url)) continue;
    const source = fs.readFileSync(url, "utf8");
    for (const lit of extractLiterals(source)) {
      if (!needsTranslation(lit.value)) continue;
      found.push({ file, line: lit.line, templated: lit.templated, text: lit.value });
    }
  }
  const unique = new Map();
  const add = (item, text) => {
    const key = frameKey(text);
    if (!key) return;
    if (!unique.has(key)) unique.set(key, { ...item, key, places: 0 });
    unique.get(key).places += 1;
  };
  for (const item of found) {
    add(item, item.text);
    // A multi-line block is translated as a block, but its lines also print on
    // their own when a value fills them, so each line gets its own entry too.
    if (item.text.includes("\n")) {
      for (const line of item.text.split("\n")) {
        if (needsTranslation(line, true)) add(item, line);
      }
    }
  }
  return [...unique.values()].sort((a, b) => a.key.localeCompare(b.key));
}
