# بوت المجموعات على تليجرام — Astraea

بوت إدارة جروح تليجرام (Telegram) شغّال على Cloudflare Workers، من غير سيرفر ولا قاعدة بيانات خارجية. كل إعدادات كل جروب بتتخزن في KV، والردود كلها بالإنجليزي لأن الجروبات اللي بيخدمها إنجليزي.

الشخصية: **Astraea**، بنت، لطيفة وخفيفة الدم، بتمزح من غير إسفاف، ومبتتكلمش مع حد بغرام ولا بتغلظ على حد. أوامر الإشراف (سبب، قاعدة، مدة) بتتكتب واضحة من غير هزار.

- الرابط: `https://telegram-group-bot.m15868473.workers.dev`
- الصحة: `GET /health`
- التحقق من الصوت (للمالك): `GET /tts-check` مع هيدر `x-tts-key`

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
- أفكار وألعاب: تخمين، تريفيا، حجر ورقة مقص، إلخ.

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

---

## الصوت: الطريق اللي بيشتغل فعليًا

- النموذج: `@cf/deepgram/aura-2-en` على Workers AI (الصوت الافتراضي `vesta`، وكل جروب بيغيّره بـ `tts voice <name>`)، والاحتياطي `@cf/deepgram/aura-1`.
- `@cf/myshell-ai/melotts` **اتشال** من Cloudflare يوم 2026-11-20 (بيرجع خطأ `5028`)، فمينفعش نرجع له.
- للفويس بابل: بنطلب `encoding: opus` + `container: ogg`، وبنبعت بـ `sendVoice`. متأكد إنه بيشتغل: رد تليجرام بيرجع `voice.file_id`.
- لو `sendVoice` رفض الملف، البوت بيولّد mp3 وبيبعت بـ `sendAudio` (ملف صوت عادي) وبيفضل يستخدم المسار ده بعد كده.
- الطلبات بترجع `ReadableStream` مش JSON، فالاستدعاء بيتم بـ `returnRawResponse: true`.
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

---

## النشر

```bash
npm install
npx wrangler kv namespace create STATE      # مرة واحدة، وحط الـ id في wrangler.toml
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put GROQ_API_KEY        # اختياري
npx wrangler secret put GEMINI_API_KEY      # اختياري
npx wrangler secret put TTS_CHECK_KEY       # اختياري، لتشغيل /tts-check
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

202 فحص محلي، من غير أي مفتاح حقيقي: سيرفر تليجرام وهمي، ونماذج الذكاء الاصطناعي متعمولة، ويوتيوب متعمول. بيغطي الإشراف، التصعيد، الكتم والمحظور، التطهير، بوابة القواعد، تصدير واسترجاع الإعدادات، الداشبورد، الصوت (فويس بابل ← ملف صوت)، وإشعارات الخاص بحدها الأقصى.

---

## ملاحظات تشغيلية

- **مفيش حاجة بتتبعت لوحدها** غير لما أدمن يشغّلها. النشر العام للتغذية بيبدأ مقفول، والملخص اليومي مقفول، والإعلان الصوتي مقفول.
- **مفيش محتوى ديني** في البوت خالص، ولا نصوص دينية مولّدة بالذكاء الاصطناعي.
- **مفيش أي رسالة خاصة** لحد ما هو نفسه يكتب `notify on` في الشات الخاص.
- الكتابة على KV محدودة في الحد المجاني (حوالي 1000 كتابة في اليوم)، فسجل الرسائل بيتكتب كل 10 رسائل، وإعدادات الجروب بتتكتب عند التغيير بس.
- الحد الأقصى لتليجرام: مفيش مسح لرسائل أقدم من 48 ساعة، فالتطهير بيوقف عند الحد ده.
