// safety.js
// Bilingual spam/abuse classification for the anti-spam path. The keyword and
// link rules in moderation.js stay the fast path; this runs after them and only
// for messages that look worth a second opinion.
//
// The model is asked for one word. Anything that is not a known verdict is
// treated as clean, so a broken or busy model never punishes a member.

import { runChat } from "./providers.js";

export const VERDICTS = ["spam", "ads", "insult", "clean"];

const SYSTEM = [
  "You classify one chat message for a group moderator.",
  "The message can be in Arabic, English, Arabizi (Arabic in Latin letters), or a mix.",
  "Answer with exactly one word in lowercase and nothing else:",
  "spam - bulk advertising, scams, phishing, crypto or investment lures, fake giveaways, begging for money, repeated sales pitches",
  "ads - promotion of someone's channel, group, product or service",
  "insult - harassment, slurs, threats, hate speech, sexual content sent to shock",
  "clean - everything else: normal talk, questions, jokes, arguments, links to a topic under discussion, religious or political discussion",
  "When unsure, answer clean.",
].join("\n");

export function moderationMessages(text) {
  return [
    { role: "system", content: SYSTEM },
    { role: "user", content: String(text || "").slice(0, 1200) },
  ];
}

/** Pulls the verdict out of a one-word reply. Unknown words mean clean. */
export function parseVerdict(reply) {
  const word = String(reply || "")
    .toLowerCase()
    .replace(/[^a-z\s]/g, " ")
    .trim()
    .split(/\s+/)[0];
  return VERDICTS.includes(word) ? word : "clean";
}

export function verdictReason(verdict) {
  if (verdict === "ads") return "AI check: advertising";
  if (verdict === "insult") return "AI check: insulting language";
  if (verdict === "spam") return "AI check: spam";
  return "AI check";
}

// Per-group budget: the check costs a model call, so keep it bounded. A busy
// group gets one check every couple of seconds and a hard cap per hour.
const buckets = new Map();

export function allowCheck(chatId, { max = 60, perMs = 60 * 60 * 1000, minGapMs = 1500, now = Date.now() } = {}) {
  const key = String(chatId);
  const bucket = buckets.get(key) || { count: 0, start: now, last: 0 };
  if (now - bucket.start > perMs) {
    bucket.count = 0;
    bucket.start = now;
  }
  if (now - bucket.last < minGapMs) {
    buckets.set(key, bucket);
    return false;
  }
  if (bucket.count >= max) {
    buckets.set(key, bucket);
    return false;
  }
  bucket.count += 1;
  bucket.last = now;
  buckets.set(key, bucket);
  if (buckets.size > 2000) buckets.clear();
  return true;
}

export function resetSafetyState() {
  buckets.clear();
}

/**
 * @returns {Promise<string>} spam | ads | insult | clean
 */
export async function classifyMessage(env, text) {
  const result = await runChat(env, { messages: moderationMessages(text), maxTokens: 8, preferred: "groq" });
  return parseVerdict(result.text);
}
