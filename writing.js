// writing.js — the AI writing commands.
//
// Each entry is one prompt for one command word. They live here rather than in
// index.js so the i18n scan does not treat a prompt as copy someone reads: the
// answer is generated in the chat's own language by ask(), and nothing in this
// file is ever printed.
export const WRITE_TASKS = {
  essay: "Write a short, well-structured essay in four short paragraphs on the topic below.",
  story: "Write a short story of about 150 words on the topic below, with a clear ending.",
  poem: "Write a short poem of four to eight lines on the topic below. Keep it simple and rhythmic.",
  roast:
    "Write a playful, good-natured roast of the person or thing described below. Keep it funny and never cruel: no slurs, nothing about family, looks, race or religion.",
  dream:
    "Interpret the dream described below in a few short, warm sentences. Frame it as reflection, not prediction, and do not claim certainty.",
  code: "Write working code for the request below. Give only the code, with one comment at the top saying what it does.",
  debug: "Find the bug in the code or error below, explain the fix in three lines or fewer, then give the corrected code.",
  explain: "Explain what the code below does, briefly and in order, for someone who is still learning.",
  regex: "Write the regular expression for the request below, then one example string it matches and one it does not.",
  cite: "Give three reliable sources for the claim below with title and link, and one line on what each supports. If the claim is false, say so plainly.",
  flashcard: "Turn the text below into five question-and-answer flashcards, one per line as 'Q: ... / A: ...'.",
  book: "Summarize the book below in five short bullets, then one line on who would enjoy it.",
  idiom: "Explain the idiom below in one short line, with its meaning and one example sentence.",
  calories: "Estimate the calories in the food described below with a one-line breakdown, and say clearly that it is an estimate.",
  linux: "Give the exact Linux command for the task below, with one line on what it does and nothing more.",
  persona: "Answer the message below as the character or persona named at its start. Stay in character, keep it short.",
  interview: "Ask the person one interview practice question for the role below, then wait for their answer. One question only.",
};
