// i18n-lint.mjs
// Source guard for translations.
//
// Every user-visible English literal in the code has to be a key in the phrase
// table (i18n-phrases.js). This walks the source, pulls out every string
// literal that reads as English prose, and fails when one of them is not in the
// table for all nine other languages. That is what stops a new English line
// from being added later without a translation.
//
//   node i18n-lint.mjs            check, exit 1 on a missing translation
//   node i18n-lint.mjs --list     print every literal it found
//   node i18n-lint.mjs --missing  print only what is untranslated
//   node i18n-lint.mjs --json     machine readable

import fs from "node:fs";
import { LANG_CODES } from "./i18n.js";
import { PHRASES } from "./i18n-phrases.js";
import { collectLiterals } from "./i18n-extract.mjs";

const ARG_LIST = process.argv.includes("--list");
const ARG_MISSING = process.argv.includes("--missing");
const ARG_JSON = process.argv.includes("--json");

const entries = collectLiterals(fs, import.meta.url);

function covered(key) {
  const row = PHRASES[key];
  if (!row) return false;
  return LANG_CODES.every((code) => code === "en" || (row[code] && String(row[code]).trim()));
}

const missing = entries.filter((item) => !covered(item.key));

if (ARG_JSON) {
  console.log(JSON.stringify({ total: entries.length, missing: missing.map((m) => ({ key: m.key, file: m.file, line: m.line })) }, null, 2));
} else if (ARG_LIST) {
  for (const item of entries) console.log(`${item.file}:${item.line}  ${item.key.slice(0, 150)}`);
  console.log(`\n${entries.length} English literals`);
} else if (ARG_MISSING) {
  for (const item of missing) console.log(`${item.file}:${item.line}  ${item.key.slice(0, 150)}`);
  console.log(`\n${missing.length} of ${entries.length} untranslated`);
} else {
  console.log(`English literals in source: ${entries.length}`);
  console.log(`translated for all ${LANG_CODES.length - 1} languages: ${entries.length - missing.length}`);
  console.log(`missing: ${missing.length}`);
  for (const item of missing.slice(0, 20)) console.log(`  ${item.file}:${item.line}  ${item.key.slice(0, 120)}`);
}

process.exit(missing.length ? 1 : 0);
