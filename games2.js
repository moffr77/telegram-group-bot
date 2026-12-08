// Batch 3 games: flag, logo, math duel, hangman and word chain.
// Everything here is local: the banks ship in the bundle and the sums are
// generated in code, so no quota can take a game down.

const L = (en, ar, es, fr, de, pt, ru, tr, hi, id) => ({ en, ar, es, fr, de, pt, ru, tr, hi, id });

export const G = {
  flag_head: L("🏳 Guess the country", "🏳 خمّن البلد", "🏳 Adivina el país", "🏳 Devinez le pays", "🏳 Rate das Land", "🏳 Adivinhe o país", "🏳 Угадайте страну", "🏳 Ülkeyi tahmin et", "🏳 देश पहचानें", "🏳 Tebak negaranya"),
  logo_head: L("🏷 Guess the brand", "🏷 خمّن البراند", "🏷 Adivina la marca", "🏷 Devinez la marque", "🏷 Rate die Marke", "🏷 Adivinhe a marca", "🏷 Угадайте бренд", "🏷 Markayı tahmin et", "🏷 ब्रांड पहचानें", "🏷 Tebak mereknya"),
  math_head: L("➗ Math duel", "➗ تحدي حساب", "➗ Duelo de cálculo", "➗ Duel de calcul", "➗ Rechen-Duell", "➗ Duelo de contas", "➗ Математическая дуэль", "➗ Hesap düellosu", "➗ गणित की जंग", "➗ Duel hitung"),
  math_ask: L("First correct answer wins.", "أول إجابة صح تكسب.", "Gana la primera respuesta correcta.", "La première bonne réponse gagne.", "Die erste richtige Antwort gewinnt.", "A primeira resposta certa ganha.", "Побеждает первый правильный ответ.", "İlk doğru cevap kazanır.", "पहला सही जवाब जीतेगा।", "Jawaban benar pertama menang."),
  hang_head: L("🔤 Hangman", "🔤 المشنقة", "🔤 Ahorcado", "🔤 Pendu", "🔤 Galgenmännchen", "🔤 Forca", "🔤 Виселица", "🔤 Adam asmaca", "🔤 हैंगमैन", "🔤 Hangman"),
  hang_guess: L("Guess a letter: ", "خمّن حرف: ", "Adivina una letra: ", "Devinez une lettre : ", "Rate einen Buchstaben: ", "Adivinhe uma letra: ", "Угадайте букву: ", "Bir harf tahmin et: ", "एक अक्षर चुनें: ", "Tebak satu huruf: "),
  hang_win: L("You got it", "جبتها", "¡Acertaste!", "Trouvé !", "Erraten!", "Acertou!", "Угадали!", "Buldun!", "सही!", "Benar!"),
  hang_lose: L("Out of tries. The word was", "خلصت المحاولات. الكلمة كانت", "Sin intentos. La palabra era", "Plus d'essais. Le mot était", "Keine Versuche mehr. Das Wort war", "Sem tentativas. A palavra era", "Попытки кончились. Слово было", "Hakkın kalmadı. Kelime", "मौके खत्म। शब्द था", "Kesempatan habis. Katanya"),
  chain_head: L("🔗 Word chain", "🔗 سلسلة الكلمات", "🔗 Cadena de palabras", "🔗 Chaîne de mots", "🔗 Wortkette", "🔗 Corrente de palavras", "🔗 Цепочка слов", "🔗 Kelime zinciri", "🔗 शब्द श्रृंखला", "🔗 Rantai kata"),
  chain_start: L("I start with", "أبدأ بـ", "Empiezo con", "Je commence par", "Ich fange an mit", "Começo com", "Начинаю с", "Ben başlıyorum:", "मैं शुरू करती हूँ", "Aku mulai dengan"),
  chain_next: L("Next word starts with", "الكلمة الجاية تبدأ بـ", "La siguiente empieza por", "Le mot suivant commence par", "Das nächste Wort beginnt mit", "A próxima começa com", "Следующее слово начинается с", "Sıradaki kelime şununla başlar:", "अगला शब्द इससे शुरू होगा", "Kata berikutnya mulai dengan"),
  chain_ok: L("Good. My word", "تمام. كلمتي", "Bien. Mi palabra", "Bien. Mon mot", "Gut. Mein Wort", "Boa. Minha palavra", "Хорошо. Моё слово", "Güzel. Benim kelimem", "अच्छा। मेरा शब्द", "Bagus. Kataku"),
  chain_no: L("That word is not in my list, or the letter is wrong.", "الكلمة دي مش في قائمتي، أو الحرف غلط.", "Esa palabra no está en mi lista o la letra no cuadra.", "Ce mot n'est pas dans ma liste, ou la lettre ne va pas.", "Das Wort steht nicht in meiner Liste, oder der Buchstabe passt nicht.", "Essa palavra não está na minha lista, ou a letra está errada.", "Этого слова нет в моём списке, или буква не та.", "Bu kelime listemde yok ya da harf yanlış.", "वह शब्द मेरी सूची में नहीं है, या अक्षर गलत है।", "Kata itu tidak ada di daftarku, atau hurufnya salah."),
  answer_no: L("Not it.", "مش هي.", "No es esa.", "Ce n'est pas ça.", "Nicht die.", "Não é essa.", "Не то.", "Değil.", "वह नहीं।", "Bukan itu."),
  answer_ok: L("Correct", "صح", "Correcto", "Correct", "Richtig", "Certo", "Верно", "Doğru", "सही", "Benar"),
  score: L("Score", "النقط", "Puntos", "Score", "Punkte", "Pontos", "Счёт", "Puan", "स्कोर", "Skor"),
};

export function g(lang, key) {
  const row = G[key];
  return (row && (row[lang] || row.en)) || "";
}

// --- flag bank: emoji, English name, Arabic name ---------------------------
export const FLAGS = [
  ["🇪🇬", "Egypt", "مصر"], ["🇸🇦", "Saudi Arabia", "السعودية"], ["🇦🇪", "United Arab Emirates", "الإمارات"],
  ["🇲🇦", "Morocco", "المغرب"], ["🇯🇴", "Jordan", "الأردن"], ["🇰🇼", "Kuwait", "الكويت"],
  ["🇶🇦", "Qatar", "قطر"], ["🇹🇳", "Tunisia", "تونس"], ["🇩🇿", "Algeria", "الجزائر"],
  ["🇮🇶", "Iraq", "العراق"], ["🇱🇧", "Lebanon", "لبنان"], ["🇸🇾", "Syria", "سوريا"],
  ["🇯🇵", "Japan", "اليابان"], ["🇧🇷", "Brazil", "البرازيل"], ["🇨🇦", "Canada", "كندا"],
  ["🇩🇪", "Germany", "ألمانيا"], ["🇫🇷", "France", "فرنسا"], ["🇮🇹", "Italy", "إيطاليا"],
  ["🇪🇸", "Spain", "إسبانيا"], ["🇹🇷", "Turkey", "تركيا"], ["🇮🇳", "India", "الهند"],
  ["🇨🇳", "China", "الصين"], ["🇬🇧", "United Kingdom", "بريطانيا"], ["🇺🇸", "United States", "أمريكا"],
  ["🇲🇽", "Mexico", "المكسيك"], ["🇦🇷", "Argentina", "الأرجنتين"], ["🇳🇬", "Nigeria", "نيجيريا"],
  ["🇿🇦", "South Africa", "جنوب أفريقيا"], ["🇰🇷", "South Korea", "كوريا الجنوبية"], ["🇦🇺", "Australia", "أستراليا"],
];

// --- logo bank: emoji hint, brand, three decoys -----------------------------
export const LOGOS = [
  ["🍎💻", "Apple", ["Samsung", "Dell", "Lenovo"]],
  ["🔍🌐", "Google", ["Bing", "Yahoo", "DuckDuckGo"]],
  ["📦📚", "Amazon", ["eBay", "AliExpress", "Etsy"]],
  ["🎬🍿", "Netflix", ["Disney+", "Hulu", "Prime Video"]],
  ["👟✔️", "Nike", ["Adidas", "Puma", "Reebok"]],
  ["🥤🔴", "Coca-Cola", ["Pepsi", "Fanta", "Sprite"]],
  ["🍔🅼", "McDonald's", ["Burger King", "KFC", "Subway"]],
  ["🚗⚡", "Tesla", ["BMW", "Toyota", "Ford"]],
  ["📱🍏", "iPhone", ["Galaxy", "Pixel", "Xiaomi"]],
  ["💬📞", "WhatsApp", ["Telegram", "Signal", "Viber"]],
  ["🎮🕹️", "PlayStation", ["Xbox", "Nintendo", "Steam"]],
  ["☕💚", "Starbucks", ["Costa", "Dunkin", "Tim Hortons"]],
  ["👓🥽", "Meta", ["Snap", "TikTok", "Twitter"]],
  ["🧴🧼", "Dove", ["Nivea", "Axe", "Lux"]],
  ["🚀🛰️", "SpaceX", ["NASA", "Blue Origin", "Boeing"]],
];

// --- word banks: hangman and word chain, per language ----------------------
export const WORDS = {
  en: ["planet", "garden", "silver", "puzzle", "rocket", "coffee", "winter", "bridge", "market", "dragon", "orange", "pencil"],
  ar: ["مدرسة", "شمس", "قمر", "بحر", "كتاب", "قلم", "بيت", "شجرة", "طريق", "سماء", "مفتاح", "سحابة"],
  es: ["planeta", "jardín", "plata", "rompecabezas", "cohete", "café", "invierno", "puente", "mercado", "dragón"],
  fr: ["planète", "jardin", "argent", "puzzle", "fusée", "café", "hiver", "pont", "marché", "dragon"],
  de: ["planet", "garten", "silber", "rätsel", "rakete", "kaffee", "winter", "brücke", "markt", "drache"],
  pt: ["planeta", "jardim", "prata", "quebra", "foguete", "café", "inverno", "ponte", "mercado", "dragão"],
  ru: ["планета", "сад", "серебро", "загадка", "ракета", "кофе", "зима", "мост", "рынок", "дракон"],
  tr: ["gezegen", "bahçe", "gümüş", "bulmaca", "roket", "kahve", "kış", "köprü", "pazar", "ejder"],
  hi: ["ग्रह", "बगीचा", "चांदी", "पहेली", "रॉकेट", "कॉफ़ी", "सर्दी", "पुल", "बाज़ार", "अजगर"],
  id: ["planet", "taman", "perak", "teka", "roket", "kopi", "musim", "jembatan", "pasar", "naga"],
};

export function words(lang) {
  return WORDS[lang] || WORDS.en;
}

export function pick(list, n = 1) {
  const pool = [...list];
  const out = [];
  while (out.length < n && pool.length) out.push(pool.splice(Math.floor(Math.random() * pool.length), 1)[0]);
  return out;
}

export function mathProblem() {
  const kind = Math.floor(Math.random() * 4);
  const a = 2 + Math.floor(Math.random() * 48);
  const b = 2 + Math.floor(Math.random() * 48);
  if (kind === 0) return { q: `${a} + ${b}`, a: a + b };
  if (kind === 1) return { q: `${a + b} - ${b}`, a };
  if (kind === 2) return { q: `${a} × ${b}`, a: a * b };
  const c = 2 + Math.floor(Math.random() * 11);
  return { q: `${a * c} ÷ ${c}`, a };
}

// Hangman state lives in KV under hang:<chat>, word chain under chain:<chat>.
export function maskWord(word, guessed) {
  return [...word].map((ch) => (ch === " " ? " " : guessed.has(ch.toLowerCase()) ? ch : "•")).join("");
}
