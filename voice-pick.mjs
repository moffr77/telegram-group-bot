// voice-pick.mjs
// Chooses the lines worth pre-rendering, and says what each language has to
// speak. The list is the bot's own canned replies: welcome, menus, games,
// errors, acknowledgements. It is derived from what the bot actually printed in
// the audit, so a line that is no longer sent drops out on the next build.
//
//   node voice-pick.mjs [--limit 100] [--out /tmp/voice-lines.json]

import fs from "node:fs";
import { frameKey, PHRASES } from "./i18n-phrases.js";
import { LANG_CODES } from "./i18n.js";
import { needsTranslation } from "./i18n-extract.mjs";

const LIMIT = Number((process.argv.includes("--limit") && process.argv[process.argv.indexOf("--limit") + 1]) || 100);
const OUT = (process.argv.includes("--out") && process.argv[process.argv.indexOf("--out") + 1]) || "/tmp/voice-lines.json";

const CORPUS = "/tmp/i18n-en-lines.json";
const raw = fs.existsSync(CORPUS) ? JSON.parse(fs.readFileSync(CORPUS, "utf8")) : [];

// Words that put a line at the front of the queue: the ones a person hears most.
const PRIORITY = [
  "welcome", "thanks", "thank", "sorry", "done", "saved", "ready", "removed", "added",
  "error", "wrong", "cannot", "could not", "try again", "wait", "muted", "banned", "kicked",
  "warn", "rules", "game", "quiz", "score", "level", "balance", "coins", "profile", "rank",
  "note", "remind", "timer", "settings", "language", "help", "menu", "group", "admin",
];

function score(line) {
  const lower = line.toLowerCase();
  let total = 0;
  for (const word of PRIORITY) if (lower.includes(word)) total += 1;
  // A line a person hears should be short: favour the middle of the range.
  if (line.length <= 70) total += 1;
  return total;
}

function usable(line) {
  const text = String(line || "").trim();
  if (text.length < 10 || text.length > 110) return false;
  if (/[0-9]/.test(text)) return false;          // a number makes the line dynamic
  if (/[{}<>]/.test(text)) return false;          // markup or a placeholder
  if (/https?:|www\./.test(text)) return false;
  if (/^\//.test(text)) return false;             // a bare command
  if (text.includes(" · ") || text.includes(" | ")) return false; // a list block
  if (!needsTranslation(text)) return false;
  return true;
}

const picked = [...new Set(raw.filter(usable))]
  .sort((a, b) => score(b) - score(a) || a.length - b.length)
  .slice(0, LIMIT);

const out = {};
const skipped = [];
for (const line of picked) {
  const row = PHRASES[frameKey(line)];
  const perLang = {};
  for (const lang of LANG_CODES) {
    if (lang === "en") {
      perLang.en = line;
      continue;
    }
    const translated = row && row[lang] ? String(row[lang]).replace(/%\d+%/g, "").trim() : "";
    if (translated) perLang[lang] = translated;
  }
  if (Object.keys(perLang).length < 3) {
    skipped.push(line.slice(0, 60));
    continue;
  }
  out[line] = perLang;
}

fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
const counts = {};
for (const perLang of Object.values(out)) for (const lang of Object.keys(perLang)) counts[lang] = (counts[lang] || 0) + 1;
console.log(`lines picked: ${Object.keys(out).length}`);
console.log("clips per language:", JSON.stringify(counts));
if (skipped.length) console.log(`skipped (not translated enough): ${skipped.length}`);
