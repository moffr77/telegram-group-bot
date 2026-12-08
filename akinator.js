// akinator.js — the guessing game, with a local bank and no network.
//
// The bank is a list of things, each carrying the tags that describe it. A
// question asks about one tag; an answer keeps or drops every thing that does
// not match. The next question is the tag that splits what is left most evenly,
// so a handful of answers usually leaves one thing. No AI is involved, so the
// game works the same when every free limit is spent.

export const IDLE_MS = 30 * 60 * 1000;
export const MAX_QUESTIONS = 20;

// The tags, in the order a question is worth asking when two split equally.
export const TAGS = [
  "animal", "plant", "food", "drink", "electronic", "vehicle", "furniture",
  "clothing", "tool", "place", "natural", "flies", "wheels", "legs", "water",
  "kitchen", "pocket", "daily", "sound", "hot",
];

export const BANK = [
  { id: "cat", name: "a cat", ar: "قطة", tags: ["animal", "legs", "sound", "daily"] },
  { id: "dog", name: "a dog", ar: "كلب", tags: ["animal", "legs", "sound"] },
  { id: "horse", name: "a horse", ar: "حصان", tags: ["animal", "legs", "sound"] },
  { id: "bird", name: "a bird", ar: "عصفور", tags: ["animal", "legs", "flies", "sound"] },
  { id: "fish", name: "a fish", ar: "سمكة", tags: ["animal", "water"] },
  { id: "snake", name: "a snake", ar: "ثعبان", tags: ["animal"] },
  { id: "butterfly", name: "a butterfly", ar: "فراشة", tags: ["animal", "flies", "legs"] },
  { id: "tree", name: "a tree", ar: "شجرة", tags: ["plant", "natural"] },
  { id: "flower", name: "a flower", ar: "زهرة", tags: ["plant", "natural"] },
  { id: "pizza", name: "pizza", ar: "بيتزا", tags: ["food", "hot", "kitchen"] },
  { id: "bread", name: "bread", ar: "عيش", tags: ["food", "kitchen", "daily"] },
  { id: "apple", name: "an apple", ar: "تفاحة", tags: ["food", "plant", "natural"] },
  { id: "banana", name: "a banana", ar: "موزة", tags: ["food", "plant", "natural"] },
  { id: "coffee", name: "coffee", ar: "قهوة", tags: ["drink", "hot", "daily", "kitchen"] },
  { id: "tea", name: "tea", ar: "شاي", tags: ["drink", "hot", "daily", "kitchen"] },
  { id: "water", name: "water", ar: "مية", tags: ["drink", "natural", "daily"] },
  { id: "phone", name: "a phone", ar: "موبايل", tags: ["electronic", "pocket", "daily", "sound"] },
  { id: "laptop", name: "a laptop", ar: "لابتوب", tags: ["electronic", "daily", "sound"] },
  { id: "television", name: "a television", ar: "تليفزيون", tags: ["electronic", "sound", "furniture"] },
  { id: "camera", name: "a camera", ar: "كاميرا", tags: ["electronic", "pocket"] },
  { id: "car", name: "a car", ar: "عربية", tags: ["vehicle", "wheels", "daily", "sound"] },
  { id: "bicycle", name: "a bicycle", ar: "عجلة", tags: ["vehicle", "wheels", "legs"] },
  { id: "bus", name: "a bus", ar: "أتوبيس", tags: ["vehicle", "wheels", "sound"] },
  { id: "train", name: "a train", ar: "قطر", tags: ["vehicle", "wheels", "sound"] },
  { id: "airplane", name: "an airplane", ar: "طيارة", tags: ["vehicle", "flies", "sound"] },
  { id: "boat", name: "a boat", ar: "مركب", tags: ["vehicle", "water"] },
  { id: "rocket", name: "a rocket", ar: "صاروخ", tags: ["vehicle", "flies", "hot"] },
  { id: "chair", name: "a chair", ar: "كرسي", tags: ["furniture", "daily"] },
  { id: "table", name: "a table", ar: "ترابيزة", tags: ["furniture", "daily"] },
  { id: "bed", name: "a bed", ar: "سرير", tags: ["furniture", "daily"] },
  { id: "fridge", name: "a fridge", ar: "تلاجة", tags: ["furniture", "electronic", "kitchen", "daily"] },
  { id: "kettle", name: "a kettle", ar: "كتيري", tags: ["kitchen", "hot", "daily"] },
  { id: "shirt", name: "a shirt", ar: "قميص", tags: ["clothing", "daily"] },
  { id: "shoes", name: "shoes", ar: "جزمة", tags: ["clothing", "daily"] },
  { id: "hat", name: "a hat", ar: "طاقية", tags: ["clothing"] },
  { id: "hammer", name: "a hammer", ar: "شاكوش", tags: ["tool"] },
  { id: "screwdriver", name: "a screwdriver", ar: "مفك", tags: ["tool", "pocket"] },
  { id: "knife", name: "a knife", ar: "سكينة", tags: ["tool", "kitchen"] },
  { id: "spoon", name: "a spoon", ar: "معلقة", tags: ["tool", "kitchen", "daily"] },
  { id: "ball", name: "a ball", ar: "كورة", tags: ["pocket"] },
  { id: "kite", name: "a kite", ar: "طيّارة ورق", tags: ["flies"] },
  { id: "house", name: "a house", ar: "بيت", tags: ["place", "daily"] },
  { id: "school", name: "a school", ar: "مدرسة", tags: ["place"] },
  { id: "hospital", name: "a hospital", ar: "مستشفى", tags: ["place"] },
  { id: "library", name: "a library", ar: "مكتبة", tags: ["place"] },
  { id: "mountain", name: "a mountain", ar: "جبل", tags: ["natural", "place"] },
  { id: "river", name: "a river", ar: "نهر", tags: ["natural", "water"] },
  { id: "sea", name: "the sea", ar: "بحر", tags: ["natural", "water", "place"] },
  { id: "sun", name: "the sun", ar: "الشمس", tags: ["natural", "hot"] },
  { id: "moon", name: "the moon", ar: "القمر", tags: ["natural"] },
  { id: "rain", name: "rain", ar: "مطر", tags: ["natural", "water"] },
  { id: "snow", name: "snow", ar: "تلج", tags: ["natural", "water"] },
];

const BY_ID = new Map(BANK.map((item) => [item.id, item]));

export function entity(id) {
  return BY_ID.get(id) || null;
}

export function nameFor(id, lang) {
  const item = BY_ID.get(id);
  if (!item) return "";
  return lang === "ar" ? item.ar : item.name;
}

export function isStale(game, now = Date.now()) {
  return !game || now - Number(game.at || 0) > IDLE_MS;
}

export function createGame(now = Date.now()) {
  return { candidates: BANK.map((item) => item.id), asked: [], guess: null, at: now };
}

function has(game, id, tag) {
  const item = BY_ID.get(id);
  return Boolean(item && item.tags.includes(tag));
}

// The tag that leaves the most even split, and only when both sides are real.
export function nextQuestion(game) {
  const left = game.candidates;
  if (left.length <= 1) return null;
  let best = null;
  let bestScore = -1;
  for (const tag of TAGS) {
    if (game.asked.includes(tag)) continue;
    const yes = left.filter((id) => has(game, id, tag)).length;
    const no = left.length - yes;
    if (!yes || !no) continue;
    const score = Math.min(yes, no) - Math.abs(yes - no) / 1000;
    if (score > bestScore) {
      bestScore = score;
      best = tag;
    }
  }
  return best;
}

// yes, no or maybe: maybe keeps everything and only spends the question.
export function answer(game, tag, reply, now = Date.now()) {
  game.asked.push(tag);
  game.at = now;
  if (reply === "yes") game.candidates = game.candidates.filter((id) => has(game, id, tag));
  if (reply === "no") game.candidates = game.candidates.filter((id) => !has(game, id, tag));
  if (!game.candidates.length) return { done: "lost" };
  if (game.candidates.length === 1) {
    game.guess = game.candidates[0];
    return { done: "guess", id: game.guess };
  }
  const tag2 = nextQuestion(game);
  if (!tag2 || game.asked.length >= MAX_QUESTIONS) {
    game.guess = game.candidates[0];
    return { done: "guess", id: game.guess };
  }
  return { done: "ask", tag: tag2 };
}

// The guess was wrong: drop it and carry on with what is left.
export function wrong(game, now = Date.now()) {
  if (game.guess) game.candidates = game.candidates.filter((id) => id !== game.guess);
  game.guess = null;
  game.at = now;
  if (!game.candidates.length) return { done: "lost" };
  if (game.candidates.length === 1) {
    game.guess = game.candidates[0];
    return { done: "guess", id: game.guess };
  }
  const tag = nextQuestion(game);
  if (!tag || game.asked.length >= MAX_QUESTIONS) {
    game.guess = game.candidates[0];
    return { done: "guess", id: game.guess };
  }
  return { done: "ask", tag };
}
