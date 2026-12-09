// stats.js - what the bot can actually count about itself, for the owner only.
//
// Writes are the tight quota here (1,000 a day on Workers Free), so nothing in
// this file writes per message:
//
//   * a message only touches isolate memory: today's counters, and the set of
//     users this isolate has already met;
//   * a message flushes its own counters right after counting them, but only
//     when the stored day is older than a few minutes: one read at most every
//     STALE_MS per isolate, and a write only when there is something new to
//     merge, so a burst of messages costs one write and not one each. The XP
//     flush also calls it, so a busy chat is still bounded;
//   * the first time the bot ever sees a user costs one write (their row, so
//     the export can carry a name). Nothing writes for them again, ever. A new
//     group costs nothing now: the count rides the next flush.
//
// Reads are the roomy quota (100,000 a day): one read the first time an isolate
// meets a user, and three reads for the snapshot the hourly card needs. The
// card is an edit of one message, not a new message every hour.
//
// Everything here is measured. The one number that is not exact, users active
// in the last 24 hours, is built from today's and yesterday's user sets and is
// labelled approximate wherever it is shown.

import * as tg from "./telegram.js";
import { statsCard, statsCaption } from "./owner-note.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const FLUSH_MS = 60 * 60 * 1000; // the slowest the day counters may lag: the card is hourly anyway
const FLUSH_MSGS = 50; // or this many messages, whichever comes first
const STALE_MS = 10 * 60 * 1000; // a message flushes if the stored day is this old: the card is hourly, so ten minutes of lag is invisible, and it keeps a chatty day under a hundred flushes
const CARD_WINDOW_MIN = 5; // only the first minutes of an hour touch the card key
const CSV_MAX_USERS = 2000;

// Commands that start a game, so "games played" is counted rather than guessed.
const GAME_COMMANDS = new Set([
  "uno",
  "mafia",
  "akinator",
  "flag",
  "logo",
  "mathduel",
  "hangman",
  "wordchain",
  "rps",
  "ttt",
  "jk",
  "quiz",
  "scramble",
]);

const mem = {
  day: "",
  msgs: 0,
  games: 0,
  newUsers: 0,
  newGroups: 0,
  cmds: new Map(),
  users: new Map(),
  groups: new Set(),
  seen: new Set(),
  seenGroups: new Set(),
  at: 0,
  checkedAt: 0,
};

const TOTALS_KEY = "stats:all";
const CARD_KEY = "stats:card";
const dayKey = (day) => `stats:d:${day}`;
const userKey = (id) => `stats:u:${id}`;

function utcDay(ts = Date.now()) {
  return new Date(Number(ts) || Date.now()).toISOString().slice(0, 10);
}

async function readJson(env, key) {
  try {
    if (!env || !env.STATE || typeof env.STATE.get !== "function") return null;
    const raw = await env.STATE.get(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

async function writeJson(env, key, value) {
  try {
    if (!env || !env.STATE || typeof env.STATE.put !== "function") return false;
    await env.STATE.put(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

function personName(from) {
  const name = [from && from.first_name, from && from.last_name].filter(Boolean).join(" ").trim();
  if (name) return name.slice(0, 60);
  if (from && from.username) return `@${from.username}`.slice(0, 60);
  return "";
}

// One call per message. Everything cheap happens here; the only I/O is the
// first sight of a user, which has to read before it can decide not to write.
export async function noteStats(env, message, command) {
  if (!env || !env.STATE || !message || !message.chat) return;
  const chat = message.chat;
  const from = message.from || {};
  if (!chat.id) return;

  const day = utcDay();
  if (mem.day && mem.day !== day) await flushStats(env, true).catch(() => {});
  if (!mem.day) {
    mem.day = day;
    mem.at = Date.now();
  }

  mem.msgs += 1;
  if (command) {
    mem.cmds.set(command, (mem.cmds.get(command) || 0) + 1);
    if (GAME_COMMANDS.has(command)) mem.games += 1;
  }

  if (chat.type === "group" || chat.type === "supergroup") {
    const id = String(chat.id);
    if (!mem.seenGroups.has(id)) {
      mem.seenGroups.add(id);
      mem.groups.add(id);
      mem.newGroups += 1;
    }
  }

  if (!from.id || from.is_bot) return;
  const id = String(from.id);
  mem.users.set(id, (mem.users.get(id) || 0) + 1);

  if (mem.seen.has(id)) return;
  mem.seen.add(id);
  const held = await readJson(env, userKey(id));
  if (held) return;
  const wrote = await writeJson(env, userKey(id), { first: Date.now(), name: personName(from) });
  if (wrote) mem.newUsers += 1;
}

// Called from the XP flush, so the counters share its cadence instead of
// adding a write of their own to every message.
export async function flushStats(env, force) {
  if (!env || !env.STATE || !mem.day) return;
  const dirty = mem.msgs || mem.games || mem.cmds.size || mem.users.size || mem.groups.size || mem.newUsers || mem.newGroups;
  if (!dirty) return;
  const now = Date.now();

  // A message can land in an isolate that is about to end, and memory dies with
  // it, so the message path calls this itself: the question is not "have I
  // looked yet" but "how long ago did I look". One read per STALE_MS per
  // isolate at most, and a write only when the stored day is older than that,
  // so a burst of messages costs one write rather than one per message.
  const cheap = force || (mem.at && now - mem.at >= FLUSH_MS) || mem.msgs >= FLUSH_MSGS;
  const day = mem.day;
  let stored = null;
  if (!cheap) {
    if (mem.checkedAt && now - mem.checkedAt < STALE_MS) return;
    mem.checkedAt = now;
    stored = await readJson(env, dayKey(day));
    if (now - Number((stored && stored.at) || 0) < STALE_MS) return;
  }
  const delta = {
    msgs: mem.msgs,
    games: mem.games,
    newUsers: mem.newUsers,
    newGroups: mem.newGroups,
    cmds: Object.fromEntries(mem.cmds),
    users: Object.fromEntries(mem.users),
    groups: [...mem.groups],
  };
  mem.msgs = 0;
  mem.games = 0;
  mem.newUsers = 0;
  mem.newGroups = 0;
  mem.cmds = new Map();
  mem.users = new Map();
  mem.groups = new Set();
  mem.at = now;

  if (!stored) stored = await readJson(env, dayKey(day));
  stored = stored || { msgs: 0, games: 0, cmds: {}, users: {}, groups: [] };
  stored.msgs = Number(stored.msgs || 0) + delta.msgs;
  stored.games = Number(stored.games || 0) + delta.games;
  stored.cmds = stored.cmds && typeof stored.cmds === "object" ? stored.cmds : {};
  stored.users = stored.users && typeof stored.users === "object" ? stored.users : {};
  for (const [name, count] of Object.entries(delta.cmds)) stored.cmds[name] = Number(stored.cmds[name] || 0) + count;
  for (const [id, count] of Object.entries(delta.users)) stored.users[id] = Number(stored.users[id] || 0) + count;
  const groups = new Set([...(Array.isArray(stored.groups) ? stored.groups : []), ...delta.groups]);
  stored.groups = [...groups].slice(-500);
  stored.at = now;
  await writeJson(env, dayKey(day), stored);

  if (delta.newUsers || delta.newGroups) {
    const totals = (await readJson(env, TOTALS_KEY)) || { users: 0, groups: 0, first: 0 };
    totals.users = Number(totals.users || 0) + delta.newUsers;
    totals.groups = Number(totals.groups || 0) + delta.newGroups;
    if (!totals.first) totals.first = now;
    await writeJson(env, TOTALS_KEY, totals);
  }
}

export async function statsSnapshot(env, now = Date.now()) {
  const day = utcDay(now);
  const prev = utcDay(now - DAY_MS);
  const [totals, today, yesterday] = await Promise.all([
    readJson(env, TOTALS_KEY),
    readJson(env, dayKey(day)),
    readJson(env, dayKey(prev)),
  ]);
  const active = new Set([
    ...Object.keys((today && today.users) || {}),
    ...Object.keys((yesterday && yesterday.users) || {}),
  ]);
  const cmds = Object.entries((today && today.cmds) || {})
    .map(([name, count]) => [name, Number(count) || 0])
    .sort((a, b) => b[1] - a[1]);
  return {
    day,
    usersAllTime: Number((totals && totals.users) || 0),
    groupsSeen: Number((totals && totals.groups) || 0),
    countingSince: Number((totals && totals.first) || 0),
    active24: active.size,
    activeApproximate: true,
    msgs: Number((today && today.msgs) || 0),
    games: Number((today && today.games) || 0),
    top: cmds.slice(0, 5),
    commands: cmds,
    usersToday: (today && today.users) || {},
    asOf: Number((today && today.at) || 0) || now,
  };
}

// One message in the owner's DM, edited in place every hour. If it is gone
// (deleted, or the DM was cleared) one new message replaces it.
export async function statsCardRun(env, now = Date.now()) {
  if (!env || !env.STATE) return { ran: false, reason: "no kv" };
  const owner = await readJson(env, "cfg:owner");
  const chatId = owner && owner.id ? String(owner.id) : "";
  if (!chatId) return { ran: false, reason: "no owner record" };

  // Only the first minutes of an hour look at the card key, so a minute-by-
  // minute cron costs five reads an hour and nothing else. The first card after
  // a deploy goes out in that window; after that the edit lands on the hour.
  const minute = new Date(now).getUTCMinutes();
  if (minute >= CARD_WINDOW_MIN) return { ran: false, reason: "off the hour" };
  const held = await readJson(env, CARD_KEY);
  const hasCard = Boolean(held && held.message_id && String(held.chat) === chatId);
  if (hasCard && minute !== 0) return { ran: false, reason: "already edited this hour" };

  const snapshot = await statsSnapshot(env, now);
  const text = statsCard(snapshot);
  const replyMarkup = { inline_keyboard: [[{ text: "⬇️ Download the numbers (CSV)", callback_data: "bs:csv" }]] };

  if (hasCard) {
    try {
      await tg.editMessageText(env, chatId, held.message_id, text, { parse_mode: "HTML", reply_markup: replyMarkup });
      // One line in the Worker log, because an edit leaves no other trace: the
      // KV record only changes when a card is posted, so without this the log
      // cannot tell an hourly edit from a silent no-op.
      console.log(JSON.stringify({ evt: "stats.card", action: "edited", message_id: held.message_id }));
      return { ran: true, edited: true, messageId: held.message_id };
    } catch (err) {
      const reason = String((err && err.message) || err || "");
      if (/not modified/i.test(reason)) {
        console.log(JSON.stringify({ evt: "stats.card", action: "unchanged", message_id: held.message_id }));
        return { ran: true, edited: true, unchanged: true, messageId: held.message_id };
      }
      // Deleted or no longer editable: post one new card below and carry on.
    }
  }

  const sent = await tg.sendMessage(env, chatId, text, { parse_mode: "HTML", reply_markup: replyMarkup }).catch(() => null);
  const first = Array.isArray(sent) ? sent[0] : sent;
  const messageId = first && first.message_id ? first.message_id : 0;
  if (messageId) await writeJson(env, CARD_KEY, { chat: chatId, message_id: messageId, at: now });
  console.log(JSON.stringify({ evt: "stats.card", action: messageId ? "posted" : "post-failed", message_id: messageId }));
  return { ran: true, edited: false, messageId };
}

function csvCell(value) {
  const text = String(value == null ? "" : value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

// The file behind the card's button: the numbers, then one row per user who was
// active today. A read per user, and only when the owner taps the button.
export async function statsCsv(env, now = Date.now()) {
  const snapshot = await statsSnapshot(env, now);
  const rows = [["type", "id", "name", "value", "first_seen_utc"]];
  const when = new Date(snapshot.asOf).toISOString();
  rows.push(["summary", "counting_since_utc", "", when, ""]);
  rows.push(["summary", "unique_users_all_time", "", snapshot.usersAllTime, ""]);
  rows.push(["summary", "groups_seen", "", snapshot.groupsSeen, ""]);
  rows.push(["summary", "active_last_24h_approx", "", snapshot.active24, ""]);
  rows.push(["summary", "messages_today", "", snapshot.msgs, ""]);
  rows.push(["summary", "game_commands_today", "", snapshot.games, ""]);
  for (const [name, count] of snapshot.commands) rows.push(["command", name, "", count, ""]);

  const activeIds = Object.keys(snapshot.usersToday).slice(0, CSV_MAX_USERS);
  const held = await Promise.all(activeIds.map((id) => readJson(env, userKey(id))));
  activeIds.forEach((id, index) => {
    const row = held[index] || {};
    const first = row.first ? new Date(Number(row.first)).toISOString() : "";
    rows.push(["user", id, row.name || "", Number(snapshot.usersToday[id] || 0), first]);
  });

  const csv = `${rows.map((row) => row.map(csvCell).join(",")).join("\n")}\n`;
  return {
    bytes: new TextEncoder().encode(csv),
    filename: `bot-numbers-${snapshot.day}.csv`,
    caption: statsCaption(snapshot, activeIds.length),
    rows: rows.length,
  };
}
