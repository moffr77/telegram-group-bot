// Deterministic check for game content. The audit runs a game once per
// language, so it only ever sees one random pick; this walks every bank entry
// in every language and flags English that survived translation.
import { QUIZ_BANK, WYR_BANK } from "./i18n-games.js";

const LANGS = ["ar", "es", "fr", "de", "pt", "ru", "tr", "hi", "id"];
// Words a language really does use as its own, so an overlap with English is
// not a leak. Kept short and per language on purpose.
const LOANWORDS = {
  id: ["gaming", "setup", "online", "hotel", "bus", "taxi", "game"],
  de: ["gaming", "setup", "online", "computer"],
  fr: ["gaming", "online", "weekend"],
  es: ["gaming", "online", "hotel"],
  pt: ["gaming", "online", "hotel"],
  tr: ["gaming", "online", "otel"],
  hi: ["gaming", "online"],
  ru: ["online", "gaming"],
  ar: ["online", "gaming"],
};
const WORDS = (s) => (String(s).toLowerCase().match(/[a-z]{3,}/g) || []);
// Numbers, units and proper symbols are the same in every language.
const NUMERIC = /^[\d\s.,:+\-/%]+$/;
// A single capitalised word is a name (Mars, Tokyo, Nitrogen): the same word in
// many languages by design, not untranslated English.
const PROPER = /^[A-Z][a-z]+$/;

const byDesign = [];
function englishLeft(original, translated, lang) {
  if (translated === original) {
    if (NUMERIC.test(original)) return null;
    if (PROPER.test(original.trim())) { byDesign.push(`${lang}: ${original}`); return null; }
    return "unchanged";
  }
  const skip = new Set(LOANWORDS[lang] || []);
  const orig = new Set(WORDS(original).filter((w) => !skip.has(w)));
  const kept = WORDS(translated).filter((w) => orig.has(w));
  if (!kept.length) return null;
  const share = kept.length / Math.max(1, orig.size);
  return share >= 0.5 ? `english: ${kept.slice(0, 4).join(" ")}` : null;
}

let failed = 0;
const rows = [];
for (const lang of LANGS) {
  const pairs = WYR_BANK[lang] || [];
  const quiz = QUIZ_BANK[lang] || [];
  const problems = [];
  pairs.forEach(([a, b], i) => {
    for (const [side, text] of [["a", a], ["b", b]]) {
      const bad = englishLeft(WYR_BANK.en[i][side === "a" ? 0 : 1], text, lang);
      if (bad) problems.push(`wyr#${i}${side} ${bad}: ${text}`);
    }
  });
  quiz.forEach((item, i) => {
    const en = QUIZ_BANK.en[i];
    const fields = [["q", item.q, en.q], ["correct", item.correct, en.correct], ...item.wrongs.map((w, j) => [`wrong${j}`, w, en.wrongs[j]])];
    for (const [name, text, original] of fields) {
      const bad = englishLeft(original, text, lang);
      if (bad) problems.push(`quiz#${i}.${name} ${bad}: ${text}`);
    }
  });
  const total = pairs.length * 2 + quiz.length * 5;
  rows.push({ lang, total, problems: problems.length });
  if (problems.length) {
    failed += problems.length;
    console.log(`FAIL ${lang}: ${problems.length}`);
    for (const p of problems.slice(0, 12)) console.log(`   ${p.slice(0, 120)}`);
  }
}
console.log("\nlang  entries  english-left");
for (const r of rows) console.log(`${r.lang.padEnd(4)}  ${String(r.total).padStart(7)}  ${r.problems}`);
if (!WYR_BANK.en.length || !QUIZ_BANK.en.length) {
  console.log("FAIL english bank is empty");
  failed += 1;
}
if (byDesign.length) {
  // Printed in full: every string accepted unchanged is visible, never hidden.
  console.log(`\nby design (a name or a spelling the language shares, ${byDesign.length}):`);
  for (const row of byDesign) console.log(`  ${row}`);
}
console.log(failed ? `\nFAILED: ${failed} game strings still English` : "\nOK: no English left in any language's game bank");
process.exit(failed ? 1 : 0);
