// voice.js — the pre-rendered clip library.
//
// Every canned line the bot speaks was rendered once on the build host with a
// natural neural voice (voice-render.py) and packed into one bundle per
// language (voice-pack.mjs). The bundles live in KV, one key per language, so
// serving a clip costs one KV read and no Workers AI neurons. A line that is
// not in the pack falls back to live TTS, and every send says which path it
// took.
//
// Bundle layout: 4-byte big-endian index length, the JSON index
// { hash: [offset, length] } with offsets from the start of the audio, then the
// audio itself.

import { VOICE_HASHES } from "./voice-manifest.js";

const PACK_PREFIX = "voice:";
const MAX_PACKS = 4;
const packs = new Map(); // lang -> { index: Map, audio: Uint8Array }
const hashSets = new Map(); // lang -> Set of hashes in the manifest

export function voiceClipCount(lang) {
  const list = VOICE_HASHES[lang];
  return list ? list.split(",").length : 0;
}

function hashSet(lang) {
  if (!hashSets.has(lang)) hashSets.set(lang, new Set((VOICE_HASHES[lang] || "").split(",")));
  return hashSets.get(lang);
}

async function hash12(lang, text) {
  const bytes = new TextEncoder().encode(`${lang}\n${text}`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", bytes));
  let hex = "";
  for (let i = 0; i < 6; i += 1) hex += digest[i].toString(16).padStart(2, "0");
  return hex;
}

async function loadPack(env, lang) {
  if (packs.has(lang)) return packs.get(lang);
  if (!env || !env.STATE || typeof env.STATE.get !== "function") return null;
  const raw = await env.STATE.get(PACK_PREFIX + lang, "arrayBuffer");
  if (!raw || raw.byteLength < 8) return null;
  const view = new DataView(raw);
  const headLength = view.getUint32(0, false);
  if (4 + headLength > raw.byteLength) return null;
  const head = JSON.parse(new TextDecoder().decode(new Uint8Array(raw, 4, headLength)));
  const index = new Map(Object.entries(head));
  const pack = { index, audio: new Uint8Array(raw, 4 + headLength) };
  if (packs.size >= MAX_PACKS) packs.delete(packs.keys().next().value);
  packs.set(lang, pack);
  return pack;
}

// The clip for this exact line and language, or null when it was never
// rendered. A miss costs one SHA-1 and no KV read.
export async function voiceClip(env, lang, text) {
  if (!text || !VOICE_HASHES[lang]) return null;
  const candidates = [text, text.trim(), text.replace(/\s+/g, " ").trim()];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const hash = await hash12(lang, candidate);
    if (!hashSet(lang).has(hash)) continue;
    const pack = await loadPack(env, lang);
    if (!pack) return null;
    const slot = pack.index.get(hash);
    if (!slot) continue;
    const [offset, length] = slot;
    if (offset + length > pack.audio.byteLength) continue;
    return { bytes: pack.audio.slice(offset, offset + length), hash, lang, text: candidate };
  }
  return null;
}
