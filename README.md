# بوت المجموعات على تليجرام — Astraea

بوت إدارة جروح تليجرام (Telegram) شغّال على Cloudflare Workers، من غير سيرفر ولا قاعدة بيانات خارجية. كل إعدادات كل جروب بتتخزن في KV، والواجهة بعشر لغات (إنجليزي افتراضي) وكل جروب بيختار لغته.

الشخصية: **Astraea**، بنت، لطيفة وخفيفة الدم، بتمزح من غير إسفاف، ومبتتكلمش مع حد بغرام ولا بتغلظ على حد. أوامر الإشراف (سبب، قاعدة، مدة) بتتكتب واضحة من غير هزار.

- الرابط: `https://telegram-group-bot.m15868473.workers.dev`
- الصحة: `GET /health`
- التحقق من الصوت (للمالك): `GET /tts-check` مع هيدر `x-tts-key`
- تجربة أمر على البوت الشغّال (للمالك): `GET /sim?cmd=points&chat=last` مع نفس الهيدر
- `/tts-check` بياخد `lang=<code>` كمان، فتقدر تسمع أي لغة: `?lang=ar&format=voice&text=...`

---

## الميزات

**الإشراف**
- مكافحة الروابط والسبام والكلمات الممنوعة، مع تصعيد: تحذير ← كتم ← حظر.
- فحص ثنائي اللغة للرسائل بنموذج ذكاء اصطناعي (Groq الأول وبعده Gemini)، وكل قرار معاه سبب مكتوب.
- مكافحة الكتابة بالحروف الكبيرة، ومكافحة إعادة التوجيه من القنوات (بتحذير مرة واحدة لكل عضو).
- مكافحة الغزو (anti-raid): افتراضيًا 20 عضو في الدقيقة، وبعدها قفل تلقائي لحد ما الأدمن يفتح بـ `unlock`.
- التحذيرات بتنتهي بعد مدة (`warn expiry <days>`)، و`warns` بيعرض كل تحذير بسببِه وتاريخه.
- كتم بمدة وسبب (`mute 1h spamming`) ورفع الكتم تلقائيًا لما الوقت يخلص.
- `purge user <n>` بيمسح رسائل عضو برد على رسالته، وبيسأل تأكيد الأول.
- مسح رسائل الخدمة (دخول، خروج، تثبيت) لما الأدمن يشغّلها.

**الترحيب والقواعد**
- ترحيب قصير من تلات سطور: منشن حقيقي للعضو، اليوزرنيم بتاعه، والـ id، ومعاهم صورة البروفايل لو عنده.
- الكابتشا **مقفولة افتراضيًا**، لأن الأعضاء كانوا بيتشالوا قبل ما يسلموا. الأدمن بس اللي بيشغّلها بـ `captcha on`.
- قواعد الجروب (`setrules`) وبوابة قواعد (`rulesgate on`): الزرار بيبقى "I have read the rules" والكابتشا مش بتتشال غير بعد ما العضو يقراها.

**الذكاء والملخصات**
- `/ask` وأي منشن للبوت، `summary N` لآخر N رسالة، وملخص يومي في ساعة محددة.
- نسخ الرسائل الصوتية لنص (Gemini).

**التغذية من يوتيوب**
- متابعة قناة أو أكتر بالـ handle أو الـ ID، ونشر كل فيديو جديد في كل الجروبات اللي بتستخدم البوت.
- النشر بيحترم حدود تليجرام، والجروبات اللي طلعت البوت بتتشال من القائمة لوحدها.
- `feed broadcast on/off` للنشر العام، و`feed list` لعرض القنوات.

**المجتمع**
- نقاط خبرة ومستويات، وأدوار تلقائية عند مستوى معين (`role add <level> <role>`).
- ردود تلقائية (`filter add trigger | response`)، وملاحظات (`note save name | text`).
- **أركيد أزرار** فيه إيموجي، اتنين في كل صف: 🎲 Dice · 🎯 Guess the number · 🔮 8-ball · 😂 Joke · 🤔 Would you rather · 🏆 Leaderboard، وتحتها 🧠 Quiz · 🪙 Coin flip · 🔤 Word scramble · ↩️ Back.
- كل لعبة شغالة في الجروب **وفي الخاص**، والنقط بتتسجل لكل شات لوحده.
- كل لعبة ردها سطر أو اتنين وبعدها `▶️ Again`، ومفيش لستة أوامر ولا رسالة طويلة.
- Guess the number: البوت بيختار رقم من 1 لـ 100، وكل تخمين بيرد Higher/Lower مع عدّاد المحاولات (7).
- Would you rather: اختيارين وزرار 🅰️/🅱️، والعدّ بيتحدّث على نفس الرسالة.
- Joke: بنك نكت + زرار 🤖 AI joke بيولّد نكتة من موديل الذكاء، ولو الموديل وقع بيرجع للبنك.
- نفس الألعاب بالكتابة كمان: `dice [عدد]` · `coin` · `ball [سؤال]` · `wyr` · `guess` · `scramble` · `joke`.
- إعدادات الكويز والتحدي بس للأدمن (`quiz add`، `quiz daily`، `challenge set`)، وفي الخاص صاحب البوت هو الأدمن.

**الصوت (Astraea بتتكلم)**
- `say <text>`: البوت بيبعت الرسالة صوتيًا.
- الصوت الافتراضي `vesta` من أصوات aura-2-en، وكل جروب يقدر يغيّره بـ `tts voice cora` (أو helena / juno / aurora / iris / ophelia / selena / amalthea / electra).
- **صوت داخل، صوت خارج**: لو حد بعت للبوت فويس نوت في الخاص، بتتحول لنص بـ Gemini، وبترد عليه رد قصير مكتوب + فويس نوت من جملتين لتلاتة. في الجروبات الميزة دي مقفولة افتراضيًا وبتتفتح بـ `voice reply on`، وبترد بس لو الرسالة رد على البوت.
- `tts on/off` للجروب، و`tts auto on/off` لتحويل الإعلانات المجدولة لصوت.
- `voice every 09:00 <text>`: إعلان صوتي متكرر كل يوم.
- إشعارات صوتية في الخاص **بموافقة العضو بس** (`notify on` / `notify off`)، بحد أقصى 25 رسالة في كل دورة، والجروبات/الحسابات اللي بترفض بتتشال تلقائيًا.

**الإدارة**
- `dashboard`: عدد الأعضاء، رسائل النهاردة، اشتراكات الأسبوع، أنشط 5 كاتبين، الميزات الشغالة، والبلاغات.
- `promote <id> [title]` و`demote <id>`: ترقية عضو لأدمن بلقب مخصص أو سحب الصلاحية منه، ولو البوت ناقصه صلاحية بيقول أنهي واحدة.
- `reply <message id أو لينك t.me> <النص>`: البوت يرد على رسالة معينة بكلامه، في نفس الشات بس.
- `settings export` / `settings import`: تصدير واسترجاع إعدادات الجروب JSON في بلوك كود.
- `mutes` و`bans` لعرض المكتومين والمحظورين.

---

## الأوامر (English reference)

Members: `help` `id` `rules` `report` `rank` `leaderboard` `balance` `daily` `work` `summary N` `transcribe` (reply to a voice note) `note <name>` `notes` `afk [reason]` `afk off` `notify on|off` (private chat only)

Games (groups and her DM): `dice [count]` `coin` `flip` `ball [question]` `wyr` `guess` `scramble` `joke` `quiz` `leaderboard`

Admins:
| Command | What it does |
| --- | --- |
| `settings` | Show and toggle every feature |
| `welcome on/off`, `setwelcome <text>` | Welcome message |
| `antilink on/off`, `allow <domain>`, `unallow <domain>` | Link rules |
| `antispam on/off`, `setflood <n>`, `addword <w>`, `delword <w>`, `words` | Spam rules |
| `aimod on/off` | AI moderation |
| `anticaps on/off` | Shouting filter |
| `antiforward on/off` | Delete channel forwards, warn once |
| `servicemsgs on/off` | Delete join, leave and pin notices |
| `raid on/off`, `raid threshold <n>`, `unlock` | Anti-raid |
| `warn <id> [reason]`, `warns`, `resetwarns`, `warn expiry <days>` | Warnings |
| `mute <id> [1h\|30m\|2d] [reason]`, `unmute`, `mutes` | Mutes |
| `ban <id> [reason]`, `unban`, `kick`, `bans` | Bans |
| `purge user <n>` (reply) | Delete a member's last N messages, with a confirm button |
| `pin`, `del`, `clear <n>`, `lock`, `unlock`, `slowmode <s>` | Housekeeping |
| `setrules <text>`, `rulesgate on/off` | Rules before the captcha clears |
| `digest on/off`, `digest time HH:MM` | Daily digest |
| `feed add <handle\|id>`, `feed del <id>`, `feed list`, `feed broadcast on/off` | YouTube feed |
| `filter add <trigger> \| <response>`, `filter list`, `filter del <trigger>` | Auto-replies |
| `role add <level> <role>`, `role list`, `role del <level>` | Auto-roles |
| `note save <name> \| <text>`, `notes`, `note del <name>` | Notes |
| `tts on/off`, `tts auto on/off`, `say <text>`, `voice every HH:MM <text>`, `voice every off` | Voice |
| `captcha on/off` | Captcha (off by default) |
| `voice reply on/off`, `tts voice <name>` | Voice answers, voice picker |
| `promote <id> [title]`, `demote <id>` | Make an admin (with a custom title) or take it away |
| `reply <msg id or t.me link> <text>` | Post his text as a reply to that message, in this chat only |
| `settings export`, `settings import <json>` | Backup and restore |
| `dashboard` | Group stats |
| `quiz add <q> \| <right> \| <wrong> \| <wrong>`, `quiz daily HH:MM`, `quiz daily off` | Quiz bank and the daily question (setup only) |
| `challenge set <title> \| <days>`, `challenge end` | Weekly challenge (setup only) |

---

## اللغات (عشر لغات)

الأوامر والزرار والقوايم ورسايل الخطأ كلها مترجمة، واللغة بتتخزن لكل شات لوحده:

`en` English · `ar` العربية · `es` Español · `fr` Français · `de` Deutsch · `pt` Português · `ru` Русский · `tr` Türkçe · `hi` हिन्दी · `id` Bahasa Indonesia

- الاختيار: `/lang` أو `/language`، أو زرار 🌍 في القايمة. الافتراضي إنجليزي.
- العربي بيمشي من اليمين للشمال، والبوت بيبعت الرسايل العربي من غير ما يقلب الأرقام أو الروابط.
- ردود الذكاء الاصطناعي والكويز والنكتة والـ 8-ball و Would you rather كلهم بيتبعوا لغة الشات، والصوت المتولّد كمان.
- ملفات الترجمة في `i18n.js`: `LANGS`، `STRINGS` (نفس المفاتيح في كل لغة)، `t(lang, key, vars)`.
- لو مفتاح ناقص في لغة، بيرجع للإنجليزي بدل ما يطلع فراغ.

---

## الصوت: الطريق اللي بيشتغل فعليًا

- النموذج: `@cf/deepgram/aura-2-en` على Workers AI (الصوت الافتراضي `vesta`، وكل جروب بيغيّره بـ `tts voice <name>`)، والاحتياطي `@cf/deepgram/aura-1`.
- `@cf/myshell-ai/melotts` **اتشال** من Cloudflare يوم 2026-11-20 (بيرجع خطأ `5028`)، فمينفعش نرجع له.
- للفويس بابل: بنطلب `encoding: opus` + `container: ogg`، وبنبعت بـ `sendVoice`. متأكد إنه بيشتغل: رد تليجرام بيرجع `voice.file_id`.
- لو `sendVoice` رفض الملف، البوت بيولّد mp3 وبيبعت بـ `sendAudio` (ملف صوت عادي) وبيفضل يستخدم المسار ده بعد كده.
- الطلبات بترجع `ReadableStream` مش JSON، فالاستدعاء بيتم بـ `returnRawResponse: true`.
- **اللغات التانية (تسعة):** aura-2 إنجليزي بس، فبنتحوّل لـ Google `translate_tts` (من غير مفتاح، بيرجع mp3، بيتقسّم لمقاطع ≤190 حرف وبحد أقصى 6 مقاطع). اتأكدنا إنه شغّال من الـ Worker نفسه: `google-tts:ar` رجّع 30KB mp3، وتليجرام قبله كفويس بابل.
- ملاحظة: `translate_tts` endpoint عام مش موثّق ومفيش له SLA، فلو وقع بنرجع لـ aura-2 بالإنجليزي ومعاها تنبيه في اللوج.
- التكلفة: aura-2-en بحوالي 2,727 نيرون لكل 1000 حرف، يعني الجملة القصيرة بتاكل جزء بسيط من الحد المجاني اليومي. خلي `say` للأدمن بس والـ `tts auto` لما تحتاجه فعلًا.

للتأكد إن الصوت شغال:

```bash
curl -H "x-tts-key: $TTS_CHECK_KEY" \
  "https://telegram-group-bot.m15868473.workers.dev/tts-check?format=voice&text=Hello"
```

وللتأكد إن تليجرام بيقبل الصوت كفويس بابل (بيبعت رسالة صوتية في آخر جروب/شات عرفه البوت):

```bash
curl -H "x-tts-key: $TTS_CHECK_KEY" \
  "https://telegram-group-bot.m15868473.workers.dev/tts-check?format=voice&chat_id=last&text=Voice%20check"
```

ولتجربة أي أمر على النسخة الشغالة ومشاهدة رد تليجرام نفسه:

```bash
curl -H "x-tts-key: $TTS_CHECK_KEY" \
  "https://telegram-group-bot.m15868473.workers.dev/sim?cmd=points&chat=last"
```

و`/sim` بياخد كمان:

- `cb=<data>`: يشغّل زرار إنلاين زي `cb=menu:games` أو `cb=gm:dice`.
- `dry=1`: ما يبعتش حاجة لحد، بيرجّع في `messages` نص اللي كان هيتبعت وزراره. ده اللي بنختبر بيه الألعاب على النسخة الشغالة من غير ما نزعج حد.
- `as=<id>`: يتكلم باسم عضو معيّن.

```bash
curl -H "x-tts-key: $TTS_CHECK_KEY" \
  "https://telegram-group-bot.m15868473.workers.dev/sim?cb=menu:games&dry=1&chat=-1001999999999"
```

---

## أدوات سريعة (Tools)

كلها شغالة للأعضاء في الجروب وفي الخاص، من غير أي مفتاح، ومترجمة للعشر لغات (النصوص في `i18n-tools.js`، والكود في `toolkit.js`).

- **حساب وتحويل:** `calc 2^10+1` (دوال: sqrt, sin, cos, log, fact...)، `convert 10 km mi`، `convert 100 usd egp` (أسعار لحظية من open.er-api.com)، `timezone Cairo`.
- **نصوص وبيانات:** `json {…}` (تنسيق وتحقق)، `base64 hello` و `base64 decode aGVsbG8=`، `pass 20` (باسورد قوي)، `color #ff8800` (HEX/RGB/HSL + باليت)، `qr <نص أو رابط>` (صورة QR).
- **معلومات:** `define <كلمة>`، `synonym <كلمة>` (بفلتر كلمات مش مناسبة)، `wiki <موضوع>` (ويكيبيديا بلغة الشات)، `fact`، `quote`، `ip 8.8.8.8`، `rdap example.com`، `ping`، `status`.
- **تنظيم:** `todo` · `todo add اشتري لبن` · `todo done 1` · `todo del 2` · `todo clear`، `timer 10m`، `pomodoro`.
- **كتابة بالذكاء الاصطناعي** (رد على رسالة أو اكتب النص بعد الأمر): `summarize` · `rewrite` · `grammar` · `caption <موضوع>` · `hashtags <موضوع>` · `email <المطلوب>` · `prompt <برومبت>`.

كل الخدمات المجانية اللي بيستخدمها البوت من غير مفاتيح: Wikipedia، dictionaryapi.dev، uselessfacts، zenquotes، ip-api، rdap.org، open.er-api.com، api.qrserver.com. مفيش أي حاجة بتتكلف فلوس.

---

## النشر

```bash
npm install
npx wrangler kv namespace create STATE      # مرة واحدة، وحط الـ id في wrangler.toml
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put GROQ_API_KEY        # اختياري
npx wrangler secret put GEMINI_API_KEY      # اختياري
npx wrangler secret put TTS_CHECK_KEY       # اختياري، لتشغيل /tts-check و /diag
# مفتاح المالك يتبعت في هيدر x-tts-key بس، مش في الـ URL.
# /sim للاستيجنج فقط: حط SIM_ENABLED = "1" في [vars] وقت التجربة، وشيله في الإنتاج.
npx wrangler deploy
```

بعد النشر، اربط الويبهوك:

```bash
curl "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/setWebhook?url=https://<worker>.workers.dev/telegram/webhook"
```

`wrangler.toml` فيه بالفعل:

- `[[kv_namespaces]]` للـ `STATE` (إعدادات كل جروب، التحذيرات، السجل).
- `[ai] binding = "AI"` لموديلات الصوت.
- `[triggers] crons = ["* * * * *"]` للكابتشا، الإعلانات المجدولة، فحص الكتم، التغذية، والملخص اليومي.

---

## الاختبارات

```bash
node local-test.mjs
```

292 فحص محلي، من غير أي مفتاح حقيقي: سيرفر تليجرام وهمي، ونماذج الذكاء الاصطناعي متعمولة، ويوتيوب متعمول، و Google TTS متعمول. بيغطي الإشراف، التصعيد، الكتم والمحظور، التطهير، بوابة القواعد، تصدير واسترجاع الإعدادات، الداشبورد، الصوت (فويس بابل ← ملف صوت)، وإشعارات الخاص بحدها الأقصى، والأركيد كله (الزرار، الرمية، التخمين، الـ 8-ball، النكتة، Would you rather، الترتيب، والكويز) في الجروب وفي الخاص، واللغات العشر (اختيار اللغة، تخزينها، رسايل وخطأ وزرار بالعربي، رمية بالعربي، الأمر بيتقال للموديل يجاوب بالعربي، والصوت العربي بيمشي على google-tts، والرجوع للإنجليزي)، والأدوات كلها (json، base64، الآلة الحاسبة، التحويل بالوحدات والعملات، التوقيت، المعنى والمرادفات، ويكيبيديا، المعلومة والاقتباس، الـ IP والدومين، الـ ping والحالة، الـ QR، قايمة المهام، المؤقت، والكتابة بالذكاء الاصطناعي).

---

---

## مكتبة الصوت الجاهزة (أصوات طبيعية مجانية)

البوت عنده 910 مقطع صوتي متسجلين قبل كده على جهاز البناء بصوت عصبي طبيعي: 91 سطر في كل لغة من العشر لغات (العربي بصوت ar-EG-Salma، الإنجليزي Ava، ولكل لغة صوتها). المقاطع متخزنة في KV، مفتاح واحد لكل لغة، والبوت بيبعت المقطع الجاهز على طول من غير ما ينده Workers AI، يعني الصوت مجاني ومش بيصرف من حصة النيورونات اليومية.

- الحجم الكلي: 5.52 ميجا لـ 910 مقطع (16 kbps opus، مونو، 24 kHz). أكبر لغة هي العربي 658 كيلو، وأصغرها الإنجليزي 446 كيلو.
- السطر اللي مش موجود في المكتبة (زي رد ذكاء اصطناعي متولّد) بيرجع للـ TTS الحي زي الأول، فمفيش رسالة بتضيع.
- كل إرسال بيتسجل في اللوج بالمسار اللي اشتغل: `{"evt":"tts.served","path":"clip"}` أو `{"evt":"tts.served","path":"live"}`.

ليه KV مش R2 ولا حزمة الـ Worker؟ R2 لسه مش مفعّل على الحساب، وحزمة الـ Worker المضغوطة حدها 3 ميجا والصوت المضغوط أصلاً مش هيدخل فيها. قراءة واحدة من KV بتجيب أي سطر في اللغة، وبتتقري مرة واحدة وتتقعد في الذاكرة بعدها.

### إعادة التوليد أو التحديث

```bash
pip install edge-tts                        # مرة واحدة على جهاز البناء
python3 voice-render.py --only ar           # بيرسم اللي ناقص بس
node voice-pack.mjs                         # بيجمع voice/<lang>.bin + voice-manifest.js
npx wrangler kv key put "voice:ar" --path voice/ar.bin --namespace-id <STATE_ID> --remote
```

`voice-pick.mjs` بيختار السطور من اللي البوت بيقوله فعلاً. لو غيّرت نص سطر في الكود، الـ hash بيتغيّر، فالسطر الجديد مش هيتلاقى في المكتبة وهيرجع للصوت الحي لحد ما ترسمه من جديد.

## ملاحظات تشغيلية

- **مفيش حاجة بتتبعت لوحدها** غير لما أدمن يشغّلها. النشر العام للتغذية بيبدأ مقفول، والملخص اليومي مقفول، والإعلان الصوتي مقفول.
- **مفيش محتوى ديني** في البوت خالص، ولا نصوص دينية مولّدة بالذكاء الاصطناعي.
- **مفيش أي رسالة خاصة** لحد ما هو نفسه يكتب `notify on` في الشات الخاص.
- الكتابة على KV محدودة في الحد المجاني (حوالي 1000 كتابة في اليوم)، فسجل الرسائل بيتكتب كل 10 رسائل، وإعدادات الجروب بتتكتب عند التغيير بس.
- الحد الأقصى لتليجرام: مفيش مسح لرسائل أقدم من 48 ساعة، فالتطهير بيوقف عند الحد ده.
