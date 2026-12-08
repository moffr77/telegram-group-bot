// i18n-gen.js
// Build-time helper: translates a batch of English lines with the bot's own
// free Groq key. It exists so the phrase table can be rebuilt when the public
// translate endpoint throttles the build machine. Owner-only, and it is not in
// the scanned source list because nothing here is shown to a person.

export async function handleI18nGen(request, env) {
  const url = new URL(request.url);
  const key = request.headers.get("x-tts-key") || url.searchParams.get("key");
  if (!env.TTS_CHECK_KEY || key !== env.TTS_CHECK_KEY) return new Response("not found", { status: 404 });
  if (!env.GROQ_API_KEY) return Response.json({ error: "no groq key" }, { status: 500 });
  let body = {};
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "bad json" }, { status: 400 });
  }
  const lines = Array.isArray(body.lines) ? body.lines.slice(0, 40).map((l) => String(l).slice(0, 400)) : [];
  const lang = String(body.lang || "").slice(0, 8);
  if (!lines.length || !lang) return Response.json({ error: "need lines and lang" }, { status: 400 });
  const prompt = [
    `Translate each item of this JSON array from English into the language with ISO code "${lang}".`,
    "Keep every %1% %2% placeholder exactly as written, in the same order. Keep HTML tags, emoji, URLs and command names unchanged.",
    "Reply with only a JSON array of translated strings, same length and order, no commentary.",
    JSON.stringify(lines),
  ].join("\n");
  try {
    const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${env.GROQ_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "openai/gpt-oss-120b", temperature: 0, messages: [{ role: "user", content: prompt }] }),
    });
    const data = await res.json();
    if (!res.ok) return Response.json({ error: `groq ${res.status}`, detail: data }, { status: 502 });
    const text = String((data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || "");
    const match = text.match(/\[[\s\S]*\]/);
    const out = match ? JSON.parse(match[0]) : null;
    if (!Array.isArray(out) || out.length !== lines.length) return Response.json({ error: "shape", raw: text.slice(0, 300) }, { status: 502 });
    return Response.json({ lang, lines: out.map((l) => String(l)) });
  } catch (err) {
    return Response.json({ error: String((err && err.message) || err).slice(0, 200) }, { status: 500 });
  }
}
