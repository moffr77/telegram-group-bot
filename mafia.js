// mafia.js — the rules of Mafia, with no text a person reads and no network.
//
// Everything is local: roles, the night, the vote, the win check. The game
// keeps one table per chat, and a table nobody touched for half an hour is
// treated as abandoned so it can never lock a chat.

export const MIN_PLAYERS = 4;
export const MAX_PLAYERS = 10;
export const IDLE_MS = 30 * 60 * 1000;

export function emptyNight() {
  return { kill: null, save: null, check: null };
}

export function createGame(host, now = Date.now()) {
  return {
    phase: "lobby",
    host: host.id,
    players: [{ id: host.id, name: host.name, role: "", alive: true }],
    night: emptyNight(),
    votes: {},
    round: 1,
    at: now,
  };
}

export function isStale(game, now = Date.now()) {
  return !game || now - Number(game.at || 0) > IDLE_MS;
}

export function playerOf(game, id) {
  return game.players.find((p) => String(p.id) === String(id)) || null;
}

export function alive(game) {
  return game.players.filter((p) => p.alive);
}

export function join(game, user, now = Date.now()) {
  if (game.phase !== "lobby") return { err: "started" };
  if (playerOf(game, user.id)) return { err: "joined" };
  if (game.players.length >= MAX_PLAYERS) return { err: "full" };
  game.players.push({ id: user.id, name: user.name, role: "", alive: true });
  game.at = now;
  return { ok: true };
}

// One mafia up to six players, two from seven. The doctor and the detective
// need at least five players, otherwise the table is just villagers.
export function rolesFor(count) {
  return {
    mafia: count >= 7 ? 2 : 1,
    doctor: count >= 5 ? 1 : 0,
    detective: count >= 5 ? 1 : 0,
  };
}

export function start(game, rnd = Math.random, now = Date.now()) {
  if (game.phase !== "lobby") return { err: "started" };
  const count = game.players.length;
  if (count < MIN_PLAYERS) return { err: "few" };
  const roles = rolesFor(count);
  const order = game.players.map((_, i) => i);
  for (let i = order.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rnd() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  let seat = 0;
  const take = (role, many) => {
    for (let k = 0; k < many; k += 1) {
      game.players[order[seat]].role = role;
      seat += 1;
    }
  };
  take("mafia", roles.mafia);
  take("doctor", roles.doctor);
  take("detective", roles.detective);
  while (seat < order.length) {
    game.players[order[seat]].role = "villager";
    seat += 1;
  }
  game.phase = "night";
  game.round = 1;
  game.night = emptyNight();
  game.votes = {};
  game.at = now;
  return { ok: true };
}

const NEED = { k: "mafia", d: "doctor", x: "detective" };
const SLOT = { k: "kill", d: "save", x: "check" };

export function nightAct(game, userId, kind, targetId, now = Date.now()) {
  if (game.phase !== "night") return { err: "phase" };
  const me = playerOf(game, userId);
  if (!me) return { err: "absent" };
  if (!me.alive) return { err: "dead" };
  const role = NEED[kind];
  if (!role) return { err: "kind" };
  if (me.role !== role) return { err: "role", role };
  const target = playerOf(game, targetId);
  if (!target || !target.alive) return { err: "target" };
  if (kind === "k" && String(target.id) === String(me.id)) return { err: "self" };
  const slot = SLOT[kind];
  if (game.night[slot] != null) return { err: "done" };
  game.night[slot] = target.id;
  game.at = now;
  return { ok: true, target, ready: nightReady(game) };
}

// The night closes once the mafia chose and every living special role acted.
export function nightReady(game) {
  if (game.night.kill == null) return false;
  const living = alive(game);
  if (living.some((p) => p.role === "doctor") && game.night.save == null) return false;
  if (living.some((p) => p.role === "detective") && game.night.check == null) return false;
  return true;
}

export function resolveNight(game, now = Date.now()) {
  const victim = playerOf(game, game.night.kill);
  const saved = game.night.save != null && String(game.night.save) === String(game.night.kill);
  if (victim && !saved) victim.alive = false;
  game.night = emptyNight();
  game.votes = {};
  game.phase = "vote";
  game.at = now;
  return { victim: saved ? null : victim, saved };
}

export function vote(game, userId, targetId, now = Date.now()) {
  if (game.phase !== "vote") return { err: "phase" };
  const me = playerOf(game, userId);
  if (!me) return { err: "absent" };
  if (!me.alive) return { err: "dead" };
  if (game.votes[String(me.id)] != null) return { err: "done" };
  const target = playerOf(game, targetId);
  if (!target || !target.alive) return { err: "target" };
  game.votes[String(me.id)] = target.id;
  game.at = now;
  return { ok: true, target, ready: alive(game).every((p) => game.votes[String(p.id)] != null) };
}

// Everyone alive voted: the most votes leaves, a tie leaves nobody.
export function tally(game, now = Date.now()) {
  const counts = new Map();
  for (const targetId of Object.values(game.votes)) {
    counts.set(String(targetId), (counts.get(String(targetId)) || 0) + 1);
  }
  let top = null;
  let best = 0;
  let tie = false;
  for (const [id, many] of counts) {
    if (many > best) {
      best = many;
      top = id;
      tie = false;
    } else if (many === best) {
      tie = true;
    }
  }
  const out = top && !tie ? playerOf(game, top) : null;
  if (out) out.alive = false;
  game.votes = {};
  game.night = emptyNight();
  game.phase = "night";
  game.round += 1;
  game.at = now;
  return { out, tie: Boolean(tie) };
}

export function winner(game) {
  const living = alive(game);
  const mafia = living.filter((p) => p.role === "mafia").length;
  const others = living.length - mafia;
  if (!mafia) return "villagers";
  if (mafia >= others) return "mafia";
  return null;
}

export function leave(game, userId) {
  const at = game.players.findIndex((p) => String(p.id) === String(userId));
  if (at < 0) return { err: "absent" };
  game.players.splice(at, 1);
  delete game.votes[String(userId)];
  if (game.phase !== "lobby" && alive(game).length < 2) return { ok: true, closed: true };
  return { ok: true };
}
