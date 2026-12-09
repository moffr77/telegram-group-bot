// owner-note.js
// The note the bot sends the owner when a member writes feedback. It lives
// here, not in index.js, because it is a message to the admin rather than copy
// the chat reads, so the translation scan should leave it alone.
export function feedbackNote({ who, id, where, chatId, note }) {
  return `<b>Feedback</b>\nFrom: ${who} (${id})\nChat: ${where} (${chatId})\n\n${note}`;
}

// The hourly numbers card in the owner's DM, and the caption on its file. Both
// are admin copy: only the owner ever sees them, so they stay out of the ten
// languages the chats get, the same as the feedback note above.
export function statsCard(snapshot) {
  const s = snapshot || {};
  const since = s.countingSince ? new Date(Number(s.countingSince)).toISOString().slice(0, 10) : "today";
  const asOf = new Date(Number(s.asOf) || Date.now()).toISOString().slice(0, 16).replace("T", " ");
  const top = Array.isArray(s.top) ? s.top : [];
  const lines = [
    "<b>Bot numbers</b>",
    "──────────",
    `👤 Unique users, all time: <b>${Number(s.usersAllTime) || 0}</b> (counting since ${since})`,
    `👥 Groups seen: <b>${Number(s.groupsSeen) || 0}</b>`,
    `🔥 Active in the last 24 hours: about <b>${Number(s.active24) || 0}</b> (today plus yesterday, approximate)`,
    `💬 Messages today: <b>${Number(s.msgs) || 0}</b>`,
    `🎮 Game commands today: <b>${Number(s.games) || 0}</b>`,
  ];
  if (top.length) {
    lines.push("", "<b>Top commands today</b>");
    for (const row of top) lines.push(`• ${row[0]}: <b>${Number(row[1]) || 0}</b>`);
  } else {
    lines.push("", "No commands counted today yet.");
  }
  lines.push("", `Counted up to ${asOf} UTC. Only you can see this.`);
  return lines.join("\n");
}

export function statsCaption(snapshot, userRows) {
  const asOf = new Date(Number(snapshot && snapshot.asOf) || Date.now()).toISOString().slice(0, 16).replace("T", " ");
  return `Numbers counted up to ${asOf} UTC. ${Number(userRows) || 0} user rows from today.`;
}

export const csvWorkingNote = "Building the file...";
export const csvFailedNote = "Could not build the file just now. Try again in a minute.";
