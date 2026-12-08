// owner-note.js
// The note the bot sends the owner when a member writes feedback. It lives
// here, not in index.js, because it is a message to the admin rather than copy
// the chat reads, so the translation scan should leave it alone.
export function feedbackNote({ who, id, where, chatId, note }) {
  return `<b>Feedback</b>\nFrom: ${who} (${id})\nChat: ${where} (${chatId})\n\n${note}`;
}
