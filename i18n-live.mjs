// i18n-live.mjs
// The same check as i18n-audit.mjs, but run against the deployed Worker: it
// switches a private chat to each of the ten languages and runs a set of
// commands and buttons through /sim, then flags any line that is still English.
//
//   node i18n-live.mjs <base-url> <tts-key> <chat-id>
import { needsTranslation, frameKey } from "./i18n-extract.mjs";
import { PHRASES } from "./i18n-phrases.js";
import { LANG_CODES } from "./i18n.js";

const [base, key, chat] = process.argv.slice(2);
const PROBES = [
  { cmd: "help" },
  { cmd: "dice" },
  { cmd: "scramble" },
  { cmd: "wyr" },
  { cmd: "settings" },
  { cb: "menu:games" },
  { cb: "menu:moderation" },
];

async function sim(params) {
  const url = new URL("/sim", base);
  url.searchParams.set("key", key);
  url.searchParams.set("chat", chat);
  url.searchParams.set("dry", "1");
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetch(url);
  if (!res.ok) return [];
  const data = await res.json();
  return data.messages || [];
}

function linesOf(messages) {
  const out = [];
  for (const m of messages) {
    for (const body of [m.text, ...((m.buttons || []).flat().map((b) => b.text) || [])]) {
      if (!body) continue;
      for (const line of String(body).split("\n")) {
        const clean = line.replace(/\s+/g, " ").trim();
        if (clean) out.push(clean);
      }
    }
  }
  return out;
}

// English first: a line counts as untranslated only when the same line comes
// back word for word in another language, which is the only reliable signal
// across ten languages (two Latin words are prose in Spanish too).
await sim({ cb: "lg:en" });
const english = new Set();
for (const probe of PROBES) {
  for (const line of linesOf(await sim(probe))) english.add(line);
}

const table = [];
for (const lang of LANG_CODES) {
  await sim({ cb: `lg:${lang}` });
  const seen = [];
  for (const probe of PROBES) {
    seen.push(...linesOf(await sim(probe)));
  }
  let needs = 0;
  let leaked = 0;
  const leaks = [];
  for (const line of seen) {
    if (!english.has(line) || !needsTranslation(line)) continue;
    needs += 1;
    const row = PHRASES[frameKey(line)];
    if (row && row[lang]) continue; // translated to itself on purpose
    leaked += 1;
    if (leaks.length < 3) leaks.push(line);
  }
  const pct = needs ? Math.round(((needs - leaked) / needs) * 1000) / 10 : 100;
  table.push({ lang, needs, leaked, pct, sample: leaks, lines: seen.length });
}

console.log("live coverage from the deployed Worker (same lines as English, still English)");
console.log("lang  lines  shared  still-English  coverage");
for (const row of table) {
  console.log(`${row.lang.padEnd(4)}  ${String(row.lines).padEnd(5)}  ${String(row.needs).padEnd(6)}  ${String(row.leaked).padEnd(13)}  ${row.pct}%`);
  for (const line of row.sample) console.log(`      still English: ${line.slice(0, 90)}`);
}
