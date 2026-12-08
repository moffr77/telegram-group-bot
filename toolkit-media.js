// Info and media commands: news, markets, food, culture, space, maps, study.
// All of them use free, keyless public endpoints. No key, no card, no billing.

// Registered commands. podcast (Apple rate-limits Cloudflare egress with 429),
// anime (AniList answers 403 to a Worker) and nasa (APOD answers 503 upstream)
// are written but not switched on, because a command that fails is worse than
// no command. Their handlers stay for when the service allows us again.
import { cacheBegin, cached } from "./cache.js";

export const TOOL2_WORDS = new Set([
  "news", "stock", "recipe", "lyrics", "steam", "quake",
  "holiday", "sun", "distance", "map", "arxiv", "periodic", "ebook", "github", "graph",
]);

const M = {
  news_head: {
    en: "📰 Latest", ar: "📰 آخر الأخبار", es: "📰 Últimas noticias", fr: "📰 Dernières nouvelles",
    de: "📰 Neueste", pt: "📰 Últimas", ru: "📰 Последние новости", tr: "📰 Son haberler",
    hi: "📰 ताज़ा खबरें", id: "📰 Berita terbaru",
  },
  stock_head: {
    en: "📈 Stock", ar: "📈 السهم", es: "📈 Acción", fr: "📈 Action", de: "📈 Aktie",
    pt: "📈 Ação", ru: "📈 Акция", tr: "📈 Hisse", hi: "📈 स्टॉक", id: "📈 Saham",
  },
  recipe_head: {
    en: "🍳 Recipe", ar: "🍳 وصفة", es: "🍳 Receta", fr: "🍳 Recette", de: "🍳 Rezept",
    pt: "🍳 Receita", ru: "🍳 Рецепт", tr: "🍳 Tarif", hi: "🍳 रेसिपी", id: "🍳 Resep",
  },
  lyrics_head: {
    en: "🎵 Lyrics", ar: "🎵 كلمات الأغنية", es: "🎵 Letra", fr: "🎵 Paroles", de: "🎵 Songtext",
    pt: "🎵 Letra", ru: "🎵 Текст песни", tr: "🎵 Şarkı sözü", hi: "🎵 बोल", id: "🎵 Lirik",
  },
  podcast_head: {
    en: "🎧 Podcasts", ar: "🎧 بودكاست", es: "🎧 Podcasts", fr: "🎧 Podcasts", de: "🎧 Podcasts",
    pt: "🎧 Podcasts", ru: "🎧 Подкасты", tr: "🎧 Podcast", hi: "🎧 पॉडकास्ट", id: "🎧 Podcast",
  },
  anime_head: {
    en: "🎌 Anime", ar: "🎌 أنمي", es: "🎌 Anime", fr: "🎌 Anime", de: "🎌 Anime",
    pt: "🎌 Anime", ru: "🎌 Аниме", tr: "🎌 Anime", hi: "🎌 ऐनिमे", id: "🎌 Anime",
  },
  steam_head: {
    en: "🎮 Deals on Steam", ar: "🎮 عروض على Steam", es: "🎮 Ofertas en Steam", fr: "🎮 Promos Steam",
    de: "🎮 Angebote auf Steam", pt: "🎮 Promoções na Steam", ru: "🎮 Скидки в Steam",
    tr: "🎮 Steam indirimleri", hi: "🎮 Steam पर डील", id: "🎮 Diskon Steam",
  },
  nasa_head: {
    en: "🚀 NASA picture of the day", ar: "🚀 صورة ناسا اليوم", es: "🚀 Foto del día de la NASA",
    fr: "🚀 Photo du jour de la NASA", de: "🚀 NASA-Bild des Tages", pt: "🚀 Foto do dia da NASA",
    ru: "🚀 Фото дня NASA", tr: "🚀 NASA günün fotoğrafı", hi: "🚀 NASA की आज की तस्वीर",
    id: "🚀 Foto NASA hari ini",
  },
  quake_head: {
    en: "🌍 Earthquakes this week", ar: "🌍 زلازل الأسبوع", es: "🌍 Sismos de la semana",
    fr: "🌍 Séismes de la semaine", de: "🌍 Erdbeben diese Woche", pt: "🌍 Sismos da semana",
    ru: "🌍 Землетрясения за неделю", tr: "🌍 Bu haftanın depremleri", hi: "🌍 इस हफ्ते के भूकंप",
    id: "🌍 Gempa minggu ini",
  },
  holiday_head: {
    en: "📅 Next public holidays", ar: "📅 الإجازات الرسمية الجاية", es: "📅 Próximos festivos",
    fr: "📅 Prochains jours fériés", de: "📅 Nächste Feiertage", pt: "📅 Próximos feriados",
    ru: "📅 Ближайшие праздники", tr: "📅 Yaklaşan resmi tatiller", hi: "📅 आने वाली छुट्टियां",
    id: "📅 Hari libur berikutnya",
  },
  sun_head: {
    en: "🌅 Sun", ar: "🌅 الشمس", es: "🌅 Sol", fr: "🌅 Soleil", de: "🌅 Sonne",
    pt: "🌅 Sol", ru: "🌅 Солнце", tr: "🌅 Güneş", hi: "🌅 सूरज", id: "🌅 Matahari",
  },
  distance_head: {
    en: "🧭 Distance", ar: "🧭 المسافة", es: "🧭 Distancia", fr: "🧭 Distance", de: "🧭 Entfernung",
    pt: "🧭 Distância", ru: "🧭 Расстояние", tr: "🧭 Mesafe", hi: "🧭 दूरी", id: "🧭 Jarak",
  },
  map_head: {
    en: "🗺 Map", ar: "🗺 خريطة", es: "🗺 Mapa", fr: "🗺 Carte", de: "🗺 Karte",
    pt: "🗺 Mapa", ru: "🗺 Карта", tr: "🗺 Harita", hi: "🗺 नक्शा", id: "🗺 Peta",
  },
  arxiv_head: {
    en: "📄 Papers", ar: "📄 أوراق علمية", es: "📄 Artículos", fr: "📄 Articles",
    de: "📄 Papers", pt: "📄 Artigos", ru: "📄 Статьи", tr: "📄 Makaleler",
    hi: "📄 पेपर", id: "📄 Makalah",
  },
  periodic_head: {
    en: "🧪 Element", ar: "🧪 عنصر", es: "🧪 Elemento", fr: "🧪 Élément", de: "🧪 Element",
    pt: "🧪 Elemento", ru: "🧪 Элемент", tr: "🧪 Element", hi: "🧪 तत्व", id: "🧪 Unsur",
  },
  ebook_head: {
    en: "📚 Free books", ar: "📚 كتب مجانية", es: "📚 Libros gratis", fr: "📚 Livres gratuits",
    de: "📚 Gratis-Bücher", pt: "📚 Livros grátis", ru: "📚 Бесплатные книги",
    tr: "📚 Ücretsiz kitaplar", hi: "📚 मुफ्त किताबें", id: "📚 Buku gratis",
  },
  github_head: {
    en: "🐙 GitHub", ar: "🐙 GitHub", es: "🐙 GitHub", fr: "🐙 GitHub", de: "🐙 GitHub",
    pt: "🐙 GitHub", ru: "🐙 GitHub", tr: "🐙 GitHub", hi: "🐙 GitHub", id: "🐙 GitHub",
  },
  graph_head: {
    en: "📉 Graph", ar: "📉 رسم بياني", es: "📉 Gráfica", fr: "📉 Courbe", de: "📉 Diagramm",
    pt: "📉 Gráfico", ru: "📉 График", tr: "📉 Grafik", hi: "📉 ग्राफ", id: "📉 Grafik",
  },
  use: {
    en: "Send a name after the command, e.g. {ex}",
    ar: "اكتب اسم بعد الأمر، زي {ex}",
    es: "Escribe un nombre después del comando, p. ej. {ex}",
    fr: "Écris un nom après la commande, par ex. {ex}",
    de: "Schreib einen Namen hinter den Befehl, z. B. {ex}",
    pt: "Escreve um nome depois do comando, por ex. {ex}",
    ru: "Напиши название после команды, например {ex}",
    tr: "Komuttan sonra bir isim yaz, örn. {ex}",
    hi: "कमांड के बाद नाम लिखो, जैसे {ex}",
    id: "Tulis nama setelah perintah, mis. {ex}",
  },
  none: {
    en: "Nothing found.", ar: "ملقيتش حاجة.", es: "No encontré nada.", fr: "Rien trouvé.",
    de: "Nichts gefunden.", pt: "Não encontrei nada.", ru: "Ничего не нашла.",
    tr: "Bir şey bulamadım.", hi: "कुछ नहीं मिला।", id: "Tidak ada yang ketemu.",
  },
  fail: {
    en: "That didn't work. Try again in a moment.", ar: "محصلش، جرب تاني بعد شوية.",
    es: "No salió. Inténtalo otra vez.", fr: "Ça n'a pas marché. Réessaie dans un instant.",
    de: "Hat nicht geklappt. Versuch es gleich noch mal.", pt: "Não deu. Tenta de novo daqui a pouco.",
    ru: "Не получилось. Попробуй ещё раз чуть позже.", tr: "Olmadı. Birazdan tekrar dene.",
    hi: "नहीं हुआ। थोड़ी देर बाद फिर कोशिश करो।", id: "Belum berhasil. Coba lagi sebentar.",
  },
  ambiguous: {
    en: "Which one? Add the country, e.g. {ex}", ar: "أنهي واحد؟ اكتب البلد، زي {ex}",
    es: "¿Cuál? Añade el país, p. ej. {ex}", fr: "Lequel ? Ajoute le pays, par ex. {ex}",
    de: "Welcher? Schreib das Land dazu, z. B. {ex}", pt: "Qual deles? Acrescenta o país, por ex. {ex}",
    ru: "Какой именно? Добавь страну, например {ex}", tr: "Hangisi? Ülkeyi ekle, örn. {ex}",
    hi: "कौन सा? देश लिखो, जैसे {ex}", id: "Yang mana? Tambahkan negaranya, mis. {ex}",
  },
  where: {
    en: "I don't know that place. Try a city name.", ar: "مش عارفة المكان ده. جرب اسم مدينة.",
    es: "No conozco ese lugar. Prueba con una ciudad.", fr: "Je ne connais pas ce lieu. Essaie une ville.",
    de: "Den Ort kenne ich nicht. Versuch eine Stadt.", pt: "Não conheço esse lugar. Tenta uma cidade.",
    ru: "Не знаю такого места. Попробуй название города.", tr: "O yeri bilmiyorum. Bir şehir adı dene.",
    hi: "ये जगह मुझे नहीं पता। किसी शहर का नाम आज़माओ।", id: "Aku tidak kenal tempat itu. Coba nama kota.",
  },
};

function mt(lang, key, vars) {
  const row = M[key] || {};
  const raw = row[lang] != null ? row[lang] : row.en != null ? row.en : "";
  if (!vars) return raw;
  return raw.replace(/\{(\w+)\}/g, (match, name) => (vars[name] != null ? String(vars[name]) : match));
}

const UA = { "user-agent": "AstraeaBot/1.0 (+telegram; contact via the bot)" };

function esc(text) {
  return String(text == null ? "" : text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

async function fetchText(url, timeoutMs = 9000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: UA, signal: controller.signal });
    if (!res.ok) throw new Error(`http ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson(url, timeoutMs = 9000) {
  // Same rule as toolkit.js: a repeat ask is a cache read.
  return cached(url, async () => JSON.parse(await fetchText(url, timeoutMs)));
}

function decodeEntities(text) {
  return String(text || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

function stripTags(text) {
  // CDATA first: its brackets would otherwise be eaten as a tag with the text.
  const unwrapped = String(text || "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  return decodeEntities(unwrapped.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

// A place name alone is often two cities in two countries (Alexandria is both
// Egypt and Virginia), and a wrong match gives a confidently wrong distance.
// With no country in the query, several countries means we ask instead of pick.
async function geocode(place) {
  const explicit = String(place).includes(",");
  const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(place)}&format=json&limit=5&addressdetails=1`;
  const rows = await fetchJson(url);
  if (!Array.isArray(rows) || !rows.length) return { none: true };
  const countryOf = (row) => (row.address && (row.address.country || row.address.country_code)) || "?";
  const countries = [...new Set(rows.map(countryOf))];
  if (!explicit && countries.length > 1) {
    const seen = new Set();
    const options = [];
    for (const row of rows) {
      const label = `${row.name || String(row.display_name).split(",")[0]} (${countryOf(row)})`;
      if (seen.has(label)) continue;
      seen.add(label);
      options.push(label);
      if (options.length === 3) break;
    }
    return { ambiguous: options.join(" / ") };
  }
  const best = rows[0];
  return { lat: Number(best.lat), lon: Number(best.lon), name: best.display_name, country: countryOf(best) };
}

function clockIn(zone) {
  return new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date());
}

// A compact periodic table: symbol|name|number|atomic mass.
const ELEMENTS = `H|Hydrogen|1|1.008 He|Helium|2|4.0026 Li|Lithium|3|6.94 Be|Beryllium|4|9.0122 B|Boron|5|10.81 C|Carbon|6|12.011 N|Nitrogen|7|14.007 O|Oxygen|8|15.999 F|Fluorine|9|18.998 Ne|Neon|10|20.180 Na|Sodium|11|22.990 Mg|Magnesium|12|24.305 Al|Aluminium|13|26.982 Si|Silicon|14|28.085 P|Phosphorus|15|30.974 S|Sulfur|16|32.06 Cl|Chlorine|17|35.45 Ar|Argon|18|39.948 K|Potassium|19|39.098 Ca|Calcium|20|40.078 Sc|Scandium|21|44.956 Ti|Titanium|22|47.867 V|Vanadium|23|50.942 Cr|Chromium|24|51.996 Mn|Manganese|25|54.938 Fe|Iron|26|55.845 Co|Cobalt|27|58.933 Ni|Nickel|28|58.693 Cu|Copper|29|63.546 Zn|Zinc|30|65.38 Ga|Gallium|31|69.723 Ge|Germanium|32|72.630 As|Arsenic|33|74.922 Se|Selenium|34|78.971 Br|Bromine|35|79.904 Kr|Krypton|36|83.798 Rb|Rubidium|37|85.468 Sr|Strontium|38|87.62 Y|Yttrium|39|88.906 Zr|Zirconium|40|91.224 Nb|Niobium|41|92.906 Mo|Molybdenum|42|95.95 Tc|Technetium|43|98 Ru|Ruthenium|44|101.07 Rh|Rhodium|45|102.91 Pd|Palladium|46|106.42 Ag|Silver|47|107.87 Cd|Cadmium|48|112.41 In|Indium|49|114.82 Sn|Tin|50|118.71 Sb|Antimony|51|121.76 Te|Tellurium|52|127.60 I|Iodine|53|126.90 Xe|Xenon|54|131.29 Cs|Caesium|55|132.91 Ba|Barium|56|137.33 La|Lanthanum|57|138.91 Ce|Cerium|58|140.12 Pr|Praseodymium|59|140.91 Nd|Neodymium|60|144.24 Pm|Promethium|61|145 Sm|Samarium|62|150.36 Eu|Europium|63|151.96 Gd|Gadolinium|64|157.25 Tb|Terbium|65|158.93 Dy|Dysprosium|66|162.50 Ho|Holmium|67|164.93 Er|Erbium|68|167.26 Tm|Thulium|69|168.93 Yb|Ytterbium|70|173.05 Lu|Lutetium|71|174.97 Hf|Hafnium|72|178.49 Ta|Tantalum|73|180.95 W|Tungsten|74|183.84 Re|Rhenium|75|186.21 Os|Osmium|76|190.23 Ir|Iridium|77|192.22 Pt|Platinum|78|195.08 Au|Gold|79|196.97 Hg|Mercury|80|200.59 Tl|Thallium|81|204.38 Pb|Lead|82|207.2 Bi|Bismuth|83|208.98 Po|Polonium|84|209 At|Astatine|85|210 Rn|Radon|86|222 Fr|Francium|87|223 Ra|Radium|88|226 Ac|Actinium|89|227 Th|Thorium|90|232.04 Pa|Protactinium|91|231.04 U|Uranium|92|238.03 Np|Neptunium|93|237 Pu|Plutonium|94|244 Am|Americium|95|243 Cm|Curium|96|247 Bk|Berkelium|97|247 Cf|Californium|98|251 Es|Einsteinium|99|252 Fm|Fermium|100|257 Md|Mendelevium|101|258 No|Nobelium|102|259 Lr|Lawrencium|103|266 Rf|Rutherfordium|104|267 Db|Dubnium|105|268 Sg|Seaborgium|106|269 Bh|Bohrium|107|270 Hs|Hassium|108|269 Mt|Meitnerium|109|278 Ds|Darmstadtium|110|281 Rg|Roentgenium|111|282 Cn|Copernicium|112|285 Nh|Nihonium|113|286 Fl|Flerovium|114|289 Mc|Moscovium|115|290 Lv|Livermorium|116|293 Ts|Tennessine|117|294 Og|Oganesson|118|294`;

function findElement(query) {
  const key = String(query || "").trim().toLowerCase();
  if (!key) return null;
  for (const row of ELEMENTS.split(" ")) {
    const [symbol, name, number, mass] = row.split("|");
    if (symbol.toLowerCase() === key || name.toLowerCase() === key || number === key) {
      return { symbol, name, number, mass };
    }
  }
  return null;
}

// Samples a function so quickchart can draw it.
function sampleFunction(expr) {
  const points = [];
  for (let x = -10; x <= 10; x += 0.25) {
    const clean = expr.replace(/(^|[^a-zA-Z])x(?![a-zA-Z])/g, `$1(${x})`);
    try {
      const y = evaluateExpression(clean);
      if (Number.isFinite(y) && Math.abs(y) < 1e4) points.push({ x: Number(x.toFixed(2)), y: Number(y.toFixed(3)) });
    } catch {
      // A gap in the domain is fine; skip the point.
    }
  }
  return points;
}

function evaluateExpression(src) {
  const tokens = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      let j = i;
      while (j < src.length && /[0-9.]/.test(src[j])) j += 1;
      tokens.push({ type: "num", value: Number(src.slice(i, j)) });
      i = j;
      continue;
    }
    if (/[a-zA-Z]/.test(ch)) {
      let j = i;
      while (j < src.length && /[a-zA-Z0-9]/.test(src[j])) j += 1;
      tokens.push({ type: "name", value: src.slice(i, j).toLowerCase() });
      i = j;
      continue;
    }
    if ("+-*/%^(),".includes(ch)) {
      tokens.push({ type: "op", value: ch });
      i += 1;
      continue;
    }
    throw new Error("bad");
  }
  let pos = 0;
  const peek = () => tokens[pos];
  const eat = (value) => {
    if (!tokens[pos] || tokens[pos].value !== value) throw new Error("bad");
    pos += 1;
  };
  const CONST = { pi: Math.PI, e: Math.E };
  const FN = {
    sqrt: Math.sqrt, abs: Math.abs, sin: Math.sin, cos: Math.cos, tan: Math.tan,
    ln: Math.log, log: Math.log10, exp: Math.exp, floor: Math.floor, ceil: Math.ceil, round: Math.round,
  };
  function expr() {
    let left = term();
    while (peek() && peek().type === "op" && (peek().value === "+" || peek().value === "-")) {
      const op = tokens[pos].value;
      pos += 1;
      const right = term();
      left = op === "+" ? left + right : left - right;
    }
    return left;
  }
  function term() {
    let left = power();
    for (;;) {
      const next = peek();
      if (!next) break;
      if (next.type === "op" && (next.value === "*" || next.value === "/" || next.value === "%")) {
        const op = tokens[pos].value;
        pos += 1;
        const right = power();
        if (op === "*") left *= right;
        else if (op === "/") left /= right;
        else left %= right;
        continue;
      }
      // Implicit multiplication: 3x, 2(pi), (x+1)(x-1).
      if (next.type === "num" || next.type === "name" || next.value === "(") {
        left *= power();
        continue;
      }
      break;
    }
    return left;
  }
  function power() {
    const base = unary();
    if (peek() && peek().type === "op" && peek().value === "^") {
      pos += 1;
      return base ** power();
    }
    return base;
  }
  function unary() {
    if (peek() && peek().type === "op" && (peek().value === "-" || peek().value === "+")) {
      const op = tokens[pos].value;
      pos += 1;
      const value = unary();
      return op === "-" ? -value : value;
    }
    return atom();
  }
  function atom() {
    const token = peek();
    if (!token) throw new Error("bad");
    if (token.type === "num") {
      pos += 1;
      return token.value;
    }
    if (token.type === "name") {
      pos += 1;
      if (peek() && peek().value === "(") {
        eat("(");
        const value = expr();
        eat(")");
        if (!FN[token.value]) throw new Error("bad");
        return FN[token.value](value);
      }
      if (CONST[token.value] != null) return CONST[token.value];
      throw new Error("bad");
    }
    if (token.value === "(") {
      eat("(");
      const value = expr();
      eat(")");
      return value;
    }
    throw new Error("bad");
  }
  const out = expr();
  if (pos !== tokens.length) throw new Error("bad");
  return out;
}

export async function runTool2(name, args, opts = {}) {
  cacheBegin(opts.env || {});
  const lang = opts.lang || "en";
  const raw = String(args || "").trim();
  const ask = (example) => ({ text: mt(lang, "use", { ex: example }) });

  if (name === "news") {
    const locale = lang === "ar" ? { hl: "ar", gl: "EG", ceid: "EG:ar" } : { hl: "en-US", gl: "US", ceid: "US:en" };
    const base = raw
      ? `https://news.google.com/rss/search?q=${encodeURIComponent(raw)}&hl=${locale.hl}&gl=${locale.gl}&ceid=${locale.ceid}`
      : `https://news.google.com/rss?hl=${locale.hl}&gl=${locale.gl}&ceid=${locale.ceid}`;
    const feeds = raw
      ? [base]
      : lang === "ar"
        ? [base, "https://www.aljazeera.net/aljazeerarss/a7c186be-1baa-4bd4-9d80-a84db769f779/73d0e1b4-532f-45ef-b135-bfdff8b8cab9"]
        : [base, "https://feeds.bbci.co.uk/news/rss.xml"];
    let xml = "";
    let items = [];
    for (const feed of feeds) {
      try {
        const body = await fetchText(feed);
        const found = [...body.matchAll(/<item>([\s\S]*?)<\/item>/g)];
        if (found.length) {
          xml = body;
          items = found.slice(0, 6);
          break;
        }
      } catch {
        // Try the next feed.
      }
    }
    try {
      if (!items.length) return { text: mt(lang, "fail") };
      const lines = items.map((item, index) => {
        const title = stripTags((/<title>([\s\S]*?)<\/title>/.exec(item[1]) || [])[1] || "");
        const link = decodeEntities((/<link>([\s\S]*?)<\/link>/.exec(item[1]) || [])[1] || "");
        return `${index + 1}. <a href="${esc(link)}">${esc(title.slice(0, 110))}</a>`;
      });
      return { html: true, text: `<b>${mt(lang, "news_head")}${raw ? `: ${esc(raw)}` : ""}</b>\n${lines.join("\n")}` };
    } catch {
      return { text: mt(lang, "fail") };
    }
  }

  if (name === "stock") {
    const symbol = (raw.split(/\s+/)[0] || "").toUpperCase();
    if (!symbol) return ask("stock AAPL");
    try {
      const data = await fetchJson(
        `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=5d`
      );
      const result = data && data.chart && data.chart.result && data.chart.result[0];
      const meta = result && result.meta;
      const price = meta && meta.regularMarketPrice;
      if (!Number.isFinite(price)) return { text: mt(lang, "none") };
      const previous = Number(meta.chartPreviousClose || meta.previousClose || 0);
      const change = previous ? ((price - previous) / previous) * 100 : 0;
      const arrow = change >= 0 ? "🟢 ▲" : "🔴 ▼";
      const when = meta.regularMarketTime ? new Date(meta.regularMarketTime * 1000).toISOString().slice(0, 16).replace("T", " ") : "";
      return {
        html: true,
        text: `${mt(lang, "stock_head")}: <b>${esc(meta.symbol || symbol)}</b>\n${arrow} ${price} ${esc(meta.currency || "")} (${change >= 0 ? "+" : ""}${change.toFixed(2)}%)\n${previous ? `prev ${previous} · ` : ""}${when} UTC`,
      };
    } catch {
      return { text: mt(lang, "none") };
    }
  }

  if (name === "recipe") {
    if (!raw) return ask("recipe chicken");
    try {
      const data = await fetchJson(`https://www.themealdb.com/api/json/v1/1/search.php?s=${encodeURIComponent(raw)}`);
      const meal = data && Array.isArray(data.meals) ? data.meals[0] : null;
      if (!meal) return { text: mt(lang, "none") };
      const steps = String(meal.strInstructions || "").replace(/\s+/g, " ").slice(0, 700);
      return {
        html: true,
        text: `${mt(lang, "recipe_head")}: <b>${esc(meal.strMeal)}</b>\n${esc(meal.strArea || "")} · ${esc(meal.strCategory || "")}\n\n${esc(steps)}\n\n${meal.strYoutube ? `<a href="${esc(meal.strYoutube)}">▶️</a>` : ""} ${meal.strSource ? `<a href="${esc(meal.strSource)}">source</a>` : ""}`,
      };
    } catch {
      return { text: mt(lang, "fail") };
    }
  }

  if (name === "lyrics") {
    if (!raw) return ask("lyrics Coldplay - Yellow");
    const split = raw.split(/\s+-\s+|\s+by\s+/i);
    let artist = split.length > 1 ? split[0].trim() : "";
    let title = split.length > 1 ? split[1].trim() : raw;
    try {
      if (!artist) {
        const suggest = await fetchJson(`https://api.lyrics.ovh/suggest/${encodeURIComponent(title)}`);
        const hit = suggest && suggest.data && suggest.data[0];
        if (!hit) return { text: mt(lang, "none") };
        artist = hit.artist.name;
        title = hit.title;
      }
      const data = await fetchJson(`https://api.lyrics.ovh/v1/${encodeURIComponent(artist)}/${encodeURIComponent(title)}`);
      const lyrics = String((data && data.lyrics) || "").replace(/\r/g, "").trim();
      if (!lyrics) return { text: mt(lang, "none") };
      return { text: `${mt(lang, "lyrics_head")}: ${artist} - ${title}\n\n${lyrics.slice(0, 3000)}` };
    } catch {
      return { text: mt(lang, "none") };
    }
  }

  if (name === "podcast") {
    if (!raw) return ask("podcast history");
    try {
      const data = await fetchJson(`https://itunes.apple.com/search?term=${encodeURIComponent(raw)}&entity=podcastEpisode&limit=3`);
      const rows = (data && data.results) || [];
      if (!rows.length) return { text: mt(lang, "none") };
      const lines = rows.map((row) => {
        const title = String(row.trackName || row.collectionName || "").slice(0, 90);
        return `• <a href="${esc(row.trackViewUrl || "")}">${esc(title)}</a>\n  ${esc(row.collectionName || "")}`;
      });
      return { html: true, text: `<b>${mt(lang, "podcast_head")}</b>\n${lines.join("\n")}` };
    } catch {
      return { text: mt(lang, "fail") };
    }
  }

  if (name === "anime") {
    if (!raw) return ask("anime one piece");
    try {
      const query = `query ($search: String) { Media(search: $search, type: ANIME) { title { romaji english } averageScore episodes status siteUrl description(asHtml: false) } }`;
      const res = await fetch("https://graphql.anilist.co", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
          origin: "https://anilist.co",
          referer: "https://anilist.co/",
        },
        body: JSON.stringify({ query, variables: { search: raw } }),
      });
      if (!res.ok) throw new Error(`anilist ${res.status}`);
      const data = await res.json();
      const hit = data && data.data && data.data.Media;
      if (!hit) return { text: mt(lang, "none") };
      const title = (hit.title && (hit.title.english || hit.title.romaji)) || raw;
      const episodes = hit.episodes ? `${hit.episodes} eps` : "ongoing";
      return {
        html: true,
        text: `${mt(lang, "anime_head")}: <b>${esc(title)}</b>\n⭐ ${hit.averageScore || "?"} · ${episodes} · ${esc(String(hit.status || "").toLowerCase())}\n\n${esc(String(hit.description || "").replace(/<[^>]+>/g, "").slice(0, 500))}\n\n${esc(hit.siteUrl || "")}`,
      };
    } catch {
      return { text: mt(lang, "fail") };
    }
  }

  if (name === "steam") {
    try {
      const data = await fetchJson("https://store.steampowered.com/api/featuredcategories?cc=us&l=en");
      const specials = (data && data.specials && data.specials.items) || [];
      if (!specials.length) return { text: mt(lang, "none") };
      const lines = specials.slice(0, 5).map((item) => {
        const price = item.final_price === 0 ? "FREE" : `${(item.final_price / 100).toFixed(2)} ${item.currency || ""}`.trim();
        return `• <a href="https://store.steampowered.com/app/${item.id}">${esc(String(item.name).slice(0, 60))}</a> — ${item.discount_percent}% · ${price}`;
      });
      return { html: true, text: `<b>${mt(lang, "steam_head")}</b>\n${lines.join("\n")}` };
    } catch {
      return { text: mt(lang, "fail") };
    }
  }

  if (name === "nasa") {
    try {
      const data = await fetchJson("https://api.nasa.gov/planetary/apod?api_key=DEMO_KEY&thumbs=true");
      if (!data) return { text: mt(lang, "none") };
      const caption = `${mt(lang, "nasa_head")}: ${String(data.title || "").slice(0, 90)}\n${String(data.explanation || "").slice(0, 500)}`;
      const image = data.media_type === "image" ? data.hdurl || data.url : data.thumbnail_url;
      if (image) return { photo: image, caption };
      return { text: caption };
    } catch {
      return { text: mt(lang, "fail") };
    }
  }

  if (name === "quake") {
    try {
      const data = await fetchJson("https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/significant_week.geojson");
      const rows = (data && data.features) || [];
      if (!rows.length) return { text: mt(lang, "none") };
      const lines = rows.slice(0, 5).map((row) => {
        const when = new Date(row.properties.time).toISOString().slice(0, 16).replace("T", " ");
        return `• M${row.properties.mag} — ${esc(String(row.properties.place || "").slice(0, 60))} (${when} UTC)`;
      });
      return { html: true, text: `<b>${mt(lang, "quake_head")}</b>\n${lines.join("\n")}` };
    } catch {
      return { text: mt(lang, "fail") };
    }
  }

  if (name === "holiday") {
    const country = (raw.split(/\s+/)[0] || "EG").toUpperCase();
    try {
      const rows = await fetchJson(`https://date.nager.at/api/v3/NextPublicHolidays/${encodeURIComponent(country)}`);
      if (!Array.isArray(rows) || !rows.length) return { text: mt(lang, "none") };
      const lines = rows.slice(0, 5).map((row) => `• ${row.date} — ${esc(row.name)}`);
      return { html: true, text: `<b>${mt(lang, "holiday_head")} (${esc(country)})</b>\n${lines.join("\n")}` };
    } catch {
      return { text: mt(lang, "none") };
    }
  }

  if (name === "sun") {
    if (!raw) return ask("sun Cairo");
    try {
      const place = await geocode(raw);
      if (place.none) return { text: mt(lang, "where") };
      if (place.ambiguous) return { text: mt(lang, "ambiguous", { ex: place.ambiguous }) };
      const data = await fetchJson(`https://api.sunrise-sunset.org/json?lat=${place.lat}&lng=${place.lon}&formatted=0`);
      const result = data && data.results;
      if (!result) return { text: mt(lang, "none") };
      const time = (iso) => String(iso).slice(11, 16);
      const total = Number(result.day_length) || 0;
      const length = `${Math.floor(total / 3600)}h ${Math.round((total % 3600) / 60)}m`;
      return {
        text: `${mt(lang, "sun_head")} — ${esc(String(place.name).split(",")[0])}\n🌅 ${time(result.sunrise)} UTC · 🌇 ${time(result.sunset)} UTC\n☀️ ${length}`,
      };
    } catch {
      return { text: mt(lang, "fail") };
    }
  }

  if (name === "distance") {
    const match = /^(.+?)\s+(?:to|→|->|-)\s+(.+)$/i.exec(raw);
    if (!match) return ask("distance Cairo to Alexandria");
    try {
      const from = await geocode(match[1]);
      if (from.none) return { text: mt(lang, "where") };
      if (from.ambiguous) return { text: mt(lang, "ambiguous", { ex: from.ambiguous }) };
      const to = await geocode(match[2]);
      if (to.none) return { text: mt(lang, "where") };
      if (to.ambiguous) return { text: mt(lang, "ambiguous", { ex: to.ambiguous }) };
      const data = await fetchJson(
        `http://router.project-osrm.org/route/v1/driving/${from.lon},${from.lat};${to.lon},${to.lat}?overview=false`
      );
      const route = data && data.routes && data.routes[0];
      if (!route) return { text: mt(lang, "none") };
      const km = Math.round(route.distance / 1000);
      const minutes = Math.round(route.duration / 60);
      const hours = Math.floor(minutes / 60);
      return {
        text: `${mt(lang, "distance_head")}\n${esc(String(from.name).split(",")[0])} → ${esc(String(to.name).split(",")[0])}\n🚗 ${km} km · ${hours ? `${hours}h ` : ""}${minutes % 60}m`,
      };
    } catch {
      return { text: mt(lang, "fail") };
    }
  }

  if (name === "map") {
    if (!raw) return ask("map Eiffel Tower");
    try {
      const place = await geocode(raw);
      if (place.none) return { text: mt(lang, "where") };
      if (place.ambiguous) return { text: mt(lang, "ambiguous", { ex: place.ambiguous }) };
      const lat = Math.round(place.lat * 10000) / 10000;
      const lon = Math.round(place.lon * 10000) / 10000;
      return {
        html: true,
        text: `${mt(lang, "map_head")}\n<b>${esc(String(place.name).slice(0, 110))}</b>\n${lat}, ${lon}\n<a href="https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=15/${lat}/${lon}">OpenStreetMap</a>`,
      };
    } catch {
      return { text: mt(lang, "fail") };
    }
  }

  if (name === "arxiv") {
    if (!raw) return ask("arxiv transformer attention");
    try {
      const xml = await fetchText(
        `http://export.arxiv.org/api/query?search_query=all:${encodeURIComponent(raw)}&max_results=3&sortBy=relevance`
      );
      const entries = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)];
      if (!entries.length) return { text: mt(lang, "none") };
      const lines = entries.slice(0, 3).map((entry) => {
        const title = stripTags((/<title>([\s\S]*?)<\/title>/.exec(entry[1]) || [])[1] || "");
        const id = decodeEntities((/<id>([\s\S]*?)<\/id>/.exec(entry[1]) || [])[1] || "");
        const published = ((/<published>([\s\S]*?)<\/published>/.exec(entry[1]) || [])[1] || "").slice(0, 10);
        return `• <a href="${esc(id)}">${esc(title.slice(0, 100))}</a> (${published})`;
      });
      return { html: true, text: `<b>${mt(lang, "arxiv_head")}</b>\n${lines.join("\n")}` };
    } catch {
      return { text: mt(lang, "fail") };
    }
  }

  if (name === "periodic") {
    if (!raw) return ask("periodic Fe");
    const element = findElement(raw);
    if (!element) return { text: mt(lang, "none") };
    return {
      text: `${mt(lang, "periodic_head")}: <b>${element.symbol}</b> — ${element.name}\nZ = ${element.number}\nAtomic mass = ${element.mass}`,
      html: true,
    };
  }

  if (name === "ebook") {
    if (!raw) return ask("ebook pride and prejudice");
    try {
      const data = await fetchJson(`https://openlibrary.org/search.json?q=${encodeURIComponent(raw)}&limit=3&fields=title,author_name,key,first_publish_year`);
      const rows = (data && data.docs) || [];
      if (!rows.length) return { text: mt(lang, "none") };
      const lines = rows.map((book) => {
        const authors = (book.author_name || []).slice(0, 1).join(", ");
        const link = `https://openlibrary.org${book.key}`;
        return `• <a href="${link}">${esc(String(book.title).slice(0, 80))}</a>${authors ? ` — ${esc(authors.slice(0, 40))}` : ""}${book.first_publish_year ? ` (${book.first_publish_year})` : ""}`;
      });
      return { html: true, text: `<b>${mt(lang, "ebook_head")}</b>\n${lines.join("\n")}` };
    } catch {
      return { text: mt(lang, "fail") };
    }
  }

  if (name === "github") {
    if (!raw) return ask("github telegram bot");
    try {
      const data = await fetchJson(
        `https://api.github.com/search/repositories?q=${encodeURIComponent(raw)}&sort=stars&order=desc&per_page=3`,
        )
      ;
      const rows = (data && data.items) || [];
      if (!rows.length) return { text: mt(lang, "none") };
      const lines = rows.map(
        (repo) => `• <a href="${esc(repo.html_url)}">${esc(repo.full_name)}</a> ⭐ ${repo.stargazers_count}\n  ${esc(String(repo.description || "").slice(0, 90))}`
      );
      return { html: true, text: `<b>${mt(lang, "github_head")}</b>\n${lines.join("\n")}` };
    } catch {
      return { text: mt(lang, "fail") };
    }
  }

  if (name === "graph") {
    if (!raw) return ask("graph x^2-3x");
    const points = sampleFunction(raw);
    if (points.length < 4) return { text: mt(lang, "fail") };
    const config = {
      type: "line",
      data: {
        datasets: [
          {
            label: raw.slice(0, 40),
            data: points,
            borderColor: "#ff8800",
            backgroundColor: "rgba(255,136,0,0.15)",
            fill: false,
            pointRadius: 0,
            borderWidth: 2,
            tension: 0.2,
          },
        ],
      },
      options: {
        scales: { xAxes: [{ type: "linear", position: "bottom" }] },
        legend: { display: false },
      },
    };
    const url = `https://quickchart.io/chart?w=600&h=400&c=${encodeURIComponent(JSON.stringify(config))}`;
    return { photo: url, caption: `${mt(lang, "graph_head")}: ${raw.slice(0, 60)}` };
  }

  return null;
}
