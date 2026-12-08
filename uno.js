// uno.js — the rules of Uno, with no text a person reads and no network.
//
// A card is a colour letter plus a value: "R5" is red five, "YS" yellow skip,
// "GR" green reverse, "B+" blue draw two. Wilds are "W" (colour change) and
// "W4" (draw four). Everything here is local: no AI, no fetch, so the game
// works the same when every free limit is spent.

export const COLORS = ["R", "Y", "G", "B"];
const EMOJI = { R: "🔴", Y: "🟡", G: "🟢", B: "🔵", W: "⚫" };
export const COLOR_WORDS = { r: "R", red: "R", y: "Y", yellow: "Y", g: "G", green: "G", b: "B", blue: "B" };
export const MAX_PLAYERS = 6;
export const START_HAND = 7;
export const IDLE_MS = 30 * 60 * 1000; // an abandoned table is gone after half an hour

export function label(card) {
  const colour = card[0];
  const value = card.slice(1);
  const face = value === "S" ? "⛔" : value === "R" ? "🔄" : value === "+" ? "+2" : colour === "W" ? (value === "4" ? "+4" : "🌈") : value;
  return `${EMOJI[colour]}${face}`;
}

export function colorEmoji(colour) {
  return EMOJI[colour] || "";
}

function shuffle(list, rnd) {
  for (let i = list.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rnd() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

export function newDeck(rnd = Math.random) {
  const deck = [];
  for (const c of COLORS) {
    deck.push(`${c}0`);
    for (let n = 1; n <= 9; n += 1) deck.push(`${c}${n}`, `${c}${n}`);
    for (const a of ["S", "R", "+"]) deck.push(`${c}${a}`, `${c}${a}`);
  }
  for (let i = 0; i < 4; i += 1) deck.push("W", "W4");
  return shuffle(deck, rnd);
}

export function canPlay(card, top, colour) {
  if (card[0] === "W") return true;
  if (card[0] === colour) return true;
  return top[0] !== "W" && card.slice(1) === top.slice(1);
}

export function createGame(host, now = Date.now()) {
  return { phase: "lobby", host: host.id, players: [{ id: host.id, name: host.name, hand: [] }], deck: [], discard: [], top: "", color: "", turn: 0, dir: 1, at: now };
}

export function isStale(game, now = Date.now()) {
  return !game || now - Number(game.at || 0) > IDLE_MS;
}

export function join(game, user, now = Date.now()) {
  if (game.phase !== "lobby") return { err: "started" };
  if (game.players.some((p) => String(p.id) === String(user.id))) return { err: "joined" };
  if (game.players.length >= MAX_PLAYERS) return { err: "full" };
  game.players.push({ id: user.id, name: user.name, hand: [] });
  game.at = now;
  return { ok: true };
}

function draw(game, rnd) {
  if (!game.deck.length) {
    const keep = game.discard.pop();
    game.deck = shuffle(game.discard.splice(0), rnd);
    game.discard = [keep];
  }
  return game.deck.pop() || null;
}

export function start(game, rnd = Math.random, now = Date.now()) {
  if (game.phase !== "lobby") return { err: "started" };
  if (game.players.length < 2) return { err: "few" };
  game.deck = newDeck(rnd);
  for (const p of game.players) {
    p.hand = [];
    for (let i = 0; i < START_HAND; i += 1) p.hand.push(draw(game, rnd));
  }
  // The first card is a plain number, so nobody starts under an effect.
  let first = draw(game, rnd);
  while (first[0] === "W" || !/^[0-9]$/.test(first.slice(1))) {
    game.deck.unshift(first);
    first = draw(game, rnd);
  }
  game.discard = [first];
  game.top = first;
  game.color = first[0];
  game.turn = 0;
  game.dir = 1;
  game.phase = "play";
  game.at = now;
  return { ok: true };
}

function step(game, from, count) {
  const n = game.players.length;
  return (((from + game.dir * count) % n) + n) % n;
}

export function current(game) {
  return game.players[game.turn];
}

// idx is the 1-based card number the player sees in their hand.
export function play(game, userId, idx, pickedColor, rnd = Math.random, now = Date.now()) {
  if (game.phase !== "play") return { err: "idle" };
  const me = current(game);
  if (String(me.id) !== String(userId)) return { err: "turn" };
  const card = me.hand[idx - 1];
  if (!card) return { err: "card" };
  if (!canPlay(card, game.top, game.color)) return { err: "nomatch", card };
  if (card[0] === "W" && !COLORS.includes(pickedColor)) return { err: "color" };
  me.hand.splice(idx - 1, 1);
  game.discard.push(card);
  game.top = card;
  game.color = card[0] === "W" ? pickedColor : card[0];
  game.at = now;
  const out = { ok: true, card, color: game.color, effect: null, victim: null, uno: me.hand.length === 1, winner: null };
  if (!me.hand.length) {
    game.phase = "done";
    out.winner = me;
    return out;
  }
  const value = card.slice(1);
  if (value === "R") {
    if (game.players.length === 2) out.effect = "skip";
    else {
      game.dir *= -1;
      out.effect = "reverse";
    }
  } else if (value === "S") out.effect = "skip";
  else if (value === "+") out.effect = "draw2";
  else if (card === "W4") out.effect = "draw4";
  let target = step(game, game.turn, 1);
  if (out.effect === "draw2" || out.effect === "draw4") {
    const victim = game.players[target];
    const takes = out.effect === "draw2" ? 2 : 4;
    for (let i = 0; i < takes; i += 1) {
      const c = draw(game, rnd);
      if (c) victim.hand.push(c);
    }
    out.victim = victim;
    target = step(game, target, 1);
  } else if (out.effect === "skip") {
    out.victim = game.players[target];
    target = step(game, target, 1);
  } else if (out.effect === "reverse") {
    target = step(game, game.turn, 1);
  }
  game.turn = target;
  out.next = game.players[game.turn];
  return out;
}

export function drawTurn(game, userId, rnd = Math.random, now = Date.now()) {
  if (game.phase !== "play") return { err: "idle" };
  const me = current(game);
  if (String(me.id) !== String(userId)) return { err: "turn" };
  const card = draw(game, rnd);
  if (card) me.hand.push(card);
  game.turn = step(game, game.turn, 1);
  game.at = now;
  return { ok: true, card, next: game.players[game.turn] };
}

export function handText(player) {
  return player.hand.map((c, i) => `${i + 1}:${label(c)}`).join("  ");
}

// Leaving a running game: the table closes below two players.
export function leave(game, userId) {
  const at = game.players.findIndex((p) => String(p.id) === String(userId));
  if (at < 0) return { err: "absent" };
  game.players.splice(at, 1);
  if (game.players.length < 2 && game.phase === "play") {
    game.phase = "done";
    return { ok: true, closed: true, winner: game.players[0] || null };
  }
  if (at < game.turn) game.turn -= 1;
  if (game.turn >= game.players.length) game.turn = 0;
  return { ok: true };
}
