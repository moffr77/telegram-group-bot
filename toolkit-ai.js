// AI commands that run on the Workers AI binding: free allocation, no key, no
// card. Image generation and image reading happen inside the Worker, so a
// spent Groq or Gemini quota cannot take them down.

export const TOOL3_WORDS = new Set(["imagine", "vision", "ocr"]);

const M = {
  need_prompt: {
    en: "Type what to draw: imagine a cat astronaut",
    ar: "اكتب عايز ترسم إيه: imagine قطة رائد فضاء",
    es: "Escribe qué dibujar: imagine un gato astronauta",
    fr: "Écrivez quoi dessiner : imagine un chat astronaute",
    de: "Schreib, was gezeichnet wird: imagine eine Katze als Astronaut",
    pt: "Escreva o que desenhar: imagine um gato astronauta",
    ru: "Напишите, что нарисовать: imagine кот-космонавт",
    tr: "Ne çizileceğini yaz: imagine astronot kedi",
    hi: "लिखें क्या बनाना है: imagine अंतरिक्ष यात्री बिल्ली",
    id: "Tulis apa yang digambar: imagine kucing astronot",
  },
  need_photo: {
    en: "Reply to a photo with this command.",
    ar: "رد على صورة بالأمر ده.",
    es: "Responde a una foto con este comando.",
    fr: "Répondez à une photo avec cette commande.",
    de: "Antworte auf ein Foto mit diesem Befehl.",
    pt: "Responda a uma foto com este comando.",
    ru: "Ответьте на фото этой командой.",
    tr: "Bu komutla bir fotoğrafa yanıt verin.",
    hi: "इस कमांड के साथ किसी फ़ोटो का जवाब दें।",
    id: "Balas sebuah foto dengan perintah ini.",
  },
  drawing: {
    en: "🎨 Drawing", ar: "🎨 برسم", es: "🎨 Dibujando", fr: "🎨 Je dessine",
    de: "🎨 Ich zeichne", pt: "🎨 Desenhando", ru: "🎨 Рисую", tr: "🎨 Çiziyorum",
    hi: "🎨 बना रही हूँ", id: "🎨 Menggambar",
  },
  seen: {
    en: "👁 What I see", ar: "👁 اللي شايفاه", es: "👁 Lo que veo", fr: "👁 Ce que je vois",
    de: "👁 Was ich sehe", pt: "👁 O que eu vejo", ru: "👁 Что я вижу", tr: "👁 Gördüğüm",
    hi: "👁 जो मुझे दिख रहा है", id: "👁 Yang kulihat",
  },
  text_in: {
    en: "🔎 Text in the image", ar: "🔎 النص اللي في الصورة", es: "🔎 Texto en la imagen",
    fr: "🔎 Texte dans l'image", de: "🔎 Text im Bild", pt: "🔎 Texto na imagem",
    ru: "🔎 Текст на картинке", tr: "🔎 Görseldeki yazı", hi: "🔎 तस्वीर में लिखा",
    id: "🔎 Teks di gambar",
  },
  no_text: {
    en: "I found no text in that image.", ar: "مفيش نص في الصورة دي.", es: "No encontré texto en esa imagen.",
    fr: "Je n'ai trouvé aucun texte dans cette image.", de: "Ich habe keinen Text im Bild gefunden.",
    pt: "Não encontrei texto nessa imagem.", ru: "Я не нашёл текста на картинке.",
    tr: "Görselde yazı bulamadım.", hi: "उस तस्वीर में कोई लिखा नहीं मिला।",
    id: "Tidak ada teks di gambar itu.",
  },
  fail: {
    en: "That did not work. Try again in a moment.", ar: "محصلش، جرب تاني بعد شوية.",
    es: "No salió. Inténtalo otra vez.", fr: "Ça n'a pas marché. Réessayez.",
    de: "Das hat nicht geklappt. Versuch es gleich noch einmal.",
    pt: "Não deu. Tente de novo.", ru: "Не вышло. Попробуйте ещё раз.",
    tr: "Olmadı. Birazdan tekrar dene.", hi: "नहीं हुआ। थोड़ी देर में फिर कोशिश करें।",
    id: "Tidak berhasil. Coba lagi sebentar.",
  },
  busy: {
    en: "The free image quota is used up for now. Try again later.",
    ar: "موديل الصور مشغول. جرب تاني بعد دقيقة.",
    es: "El modelo de imágenes está ocupado. Prueba en un minuto.",
    fr: "Le modèle d'image est occupé. Réessayez dans une minute.",
    de: "Das Bildmodell ist ausgelastet. Versuch es in einer Minute.",
    pt: "O modelo de imagens está ocupado. Tente em um minuto.",
    ru: "Модель изображений занята. Попробуйте через минуту.",
    tr: "Görsel modeli meşgul. Bir dakika sonra dene.",
    hi: "इमेज मॉडल व्यस्त है। एक मिनट बाद कोशिश करें।",
    id: "Model gambar sedang sibuk. Coba lagi sebentar lagi.",
  },
};

function mt(lang, key, vars = {}) {
  const row = M[key];
  let text = (row && (row[lang] || row.en)) || "";
  for (const [name, value] of Object.entries(vars)) text = text.split(`{${name}}`).join(String(value));
  return text;
}

const IMAGE_MODELS = [
  "@cf/black-forest-labs/flux-1-schnell",
];
const VISION_MODELS = [
  "@cf/meta/llama-3.2-11b-vision-instruct",
  "@cf/llava-hf/llava-1.5-7b-hf",
];

function toBytes(out) {
  if (!out) return null;
  if (out instanceof Uint8Array) return out;
  if (out instanceof ArrayBuffer) return new Uint8Array(out);
  if (out.image) {
    const raw = String(out.image);
    const binary = atob(raw);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }
  return null;
}

// Pollinations first: free, keyless, and it costs none of the Workers AI
// neurons that voice and chat share. Workers AI stays as the fallback for the
// days its free allocation is still there.
export let lastDrawError = "";
async function draw(env, prompt) {
  lastDrawError = "";
  try {
    const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt.slice(0, 700))}?width=768&height=768&nologo=true&seed=${Math.floor(Math.random() * 100000)}`;
    const res = await fetch(url, { headers: { "user-agent": "Mozilla/5.0 (compatible; AstraeaBot/1.0)" } });
    if (res.ok) {
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.length > 2000) return bytes;
      lastDrawError = `pollinations ${res.status} only ${bytes.length} bytes`;
    } else {
      lastDrawError = `pollinations http ${res.status}`;
    }
  } catch (err) {
    lastDrawError = String((err && err.message) || err).slice(0, 200);
  }
  if (!(env && env.AI && typeof env.AI.run === "function")) return null;
  for (const model of IMAGE_MODELS) {
    try {
      const out = await env.AI.run(model, { prompt: prompt.slice(0, 700) });
      const bytes = toBytes(out);
      if (bytes && bytes.length > 1000) return bytes;
    } catch (err) {
      lastDrawError = `${lastDrawError} | ${model}: ${String((err && err.message) || err).slice(0, 160)}`;
    }
  }
  return null;
}

async function look(env, bytes, mime, instruction) {
  if (!(env && env.AI && typeof env.AI.run === "function")) return null;
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  const dataUrl = `data:${mime || "image/jpeg"};base64,${btoa(binary)}`;
  for (const model of VISION_MODELS) {
    try {
      const out = await env.AI.run(model, {
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: instruction },
              { type: "image_url", image_url: { url: dataUrl } },
            ],
          },
        ],
        max_tokens: 600,
      });
      const text = out && (out.response || out.description || (out.choices && out.choices[0] && out.choices[0].message && out.choices[0].message.content));
      if (text) return String(text).trim();
    } catch {
      /* try the next model */
    }
  }
  return null;
}

export async function runTool3(name, args, opts = {}) {
  const lang = opts.lang || "en";
  const env = opts.env || {};
  const raw = String(args || "").trim();
  const hasAi = env && env.AI && typeof env.AI.run === "function";

  if (name === "imagine") {
    if (!raw) return { text: mt(lang, "need_prompt") };
    if (!hasAi) return { text: mt(lang, "fail") };
    const bytes = await draw(env, raw);
    if (!bytes) return { text: mt(lang, "busy") };
    return { photoBytes: bytes, caption: `${mt(lang, "drawing")}: ${raw.slice(0, 120)}` };
  }

  if (name === "vision" || name === "ocr") {
    const bytes = opts.photoBytes;
    if (!bytes || !bytes.length) return { text: mt(lang, "need_photo") };
    if (!hasAi) return { text: mt(lang, "fail") };
    const instruction =
      name === "ocr"
        ? "Extract every piece of text in this image exactly as it appears, keeping line breaks. Reply with the text only, nothing else."
        : "Describe what is in this image in two or three short sentences. Answer in the same language as this instruction's user, which is: " +
          (lang === "ar" ? "Arabic" : lang);
    const text = await look(env, bytes, opts.photoMime, instruction);
    if (!text) return { text: mt(lang, "busy") };
    if (name === "ocr" && /^[\s\S]{0,3}$/.test(text)) return { text: mt(lang, "no_text") };
    return { text: `${name === "ocr" ? mt(lang, "text_in") : mt(lang, "seen")}\n${text.slice(0, 3000)}` };
  }

  return null;
}
