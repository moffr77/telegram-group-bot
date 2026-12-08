# بوت تيليجرام على نماذج مفتوحة المصدر (من غير أي مفتاح API)

بوت تيليجرام بيرد على أسئلتك بنماذج مفتوحة المصدر، شغال على **Cloudflare Workers**،
ومن غير أي مفتاح API لأي مزود ذكاء اصطناعي. مفيش سيرفر تشغله، ومفيش عملية long polling:
تيليجرام بيبعت الرسالة على الـ Worker، والـ Worker بيرد.

---

## بيعمل إيه

- بيرد على أي رسالة نصية، بالعربي أو بالإنجليزي، وبنفس لغة المستخدم.
- عنده **سلسلة مسارات بديلة**: لو مسار وقع أو اتزنق، بيجرب اللي بعده تلقائيًا.
- أمر `/model` بيخليك تختار الموديل من زراير جوه تيليجرام.
- بيفتكر آخر 8 رسايد من المحادثة (سياق قصير) لحد ما تعمل `/reset`.
- لو كل المسارات وقعت، بيقولك بالعربي إنها مشغولة ويطلب منك تجرب بعد دقيقة. **مش بيسكت.**
- بيرفض أي تحديث جاي من غير السر بتاع الـ webhook، وبيتجاهل نفس التحديث لو تيليجرام بعته مرتين.

## المسارات المجانية اللي بيشتغل عليها

كل مسار هنا اتجرب فعليًا بتاريخ **2026-12-08** من IP نضيف ومن غير أي مفتاح:

| المسار | الموديل | مفتاح؟ | ملاحظات |
|---|---|---|---|
| Pollinations (Classic) | `gpt-oss-20b` | لا | `POST https://text.pollinations.ai/openai`. حد رسمي: طلب واحد كل 45 ثانية و100 رد في اليوم لكل IP. بيرجع `402` مع `Retry-After` لو تعديت. |
| llm7.io | `gpt-oss-20b` | لا | `POST https://api.llm7.io/v1/chat/completions`. رصيد مجاني صغير لكل IP، بيرجع `429` مع `retry_after` ثواني قليلة. |
| Pollinations (المسار النصي) | `gpt-oss-20b` | لا | `GET https://text.pollinations.ai/{question}`. نفس الخدمة بمسار تاني، بيتستخدم كخط أخير. |
| Cloudflare Workers AI | `Llama 3.3 70B` وغيره | لا | **اختياري**: بيتفعل بس لما تربط `[ai]` في `wrangler.toml`. بيشتغل على حسابك في Cloudflare بحصة مجانية يومية، ومن غير أي مفتاح. |
| مسار خارجي (OpenAI-compatible) | أي موديل | حسب اللي تظبطه | **اختياري**: بيتفعل لو ظبطت `OPENAI_COMPAT_URL`. مفيد لو حبيت تضيف Ollama عندك أو مزود تاني بعدين. |

الترتيب الافتراضي للسلسلة: `pollinations` ← `workers-ai` ← `llm7` ← `pollinations-get` ← `compat`.

> **مهم:** دي خدمات مجانية بتاعة ناس تانية. ممكن تتأخر، أو ترفض الطلب، أو تغيّر الموديل، أو
> تتقفل خالص في أي وقت. مفيش ضمان استمرار. عشان كده البوت فيه سلسلة بدائل ورسالة خطأ واضحة.
> لو محتاج استقرار حقيقي، اربط Workers AI (خطوة اختيارية تحت) أو ظبط `OPENAI_COMPAT_URL` على مزود بيدفع.

## الملفات

| الملف | وظيفته |
|---|---|
| `index.js` | الـ Worker: استقبال الـ webhook، الأوامر، بناء السياق، إرسال الرد |
| `providers.js` | المسارات المجانية + سلسلة البدائل + اختيار الموديل |
| `telegram.js` | عميل Bot API بسيط (إرسال، تقسيم النص الطويل، مؤشر الكتابة) |
| `state.js` | اختيار الموديل والذاكرة القصيرة لكل شات (KV أو ذاكرة مؤقتة) |
| `wrangler.toml` | إعداد النشر (مفيش أي سر مكتوب جواه) |
| `local-test.mjs` | اختبار محلي من غير توكن: بيعمل mock لتيليجرام ويجرب البوت كله |

---

## خطوات التشغيل (اللي بتعملها بنفسك)

### 1) اعمل البوت في BotFather

1. افتح تيليجرام وابعت لـ **@BotFather** الأمر `/newbot`.
2. اكتب اسم للبوت (أي اسم).
3. اكتب يوزرنيم لازم ينتهي بـ `bot` (مثال: `my_free_ai_bot`).
4. BotFather هيرد عليك بـ **توكن** شكله `123456789:AAE...`. ده السر بتاعك:
   **متبعتوش لأي حد، ومتحطوش في الكود ولا في الريبو.** هتستخدمه في خطوة 3 بس.

### 2) نزّل المشروع

```bash
git clone https://github.com/mohamed99900-spec/telegram-free-ai-bot.git
cd telegram-free-ai-bot
npm install
npx wrangler login
```

### 3) سجّل التوكن كـ Secret على الـ Worker

```bash
npx wrangler secret put TELEGRAM_BOT_TOKEN
```

هيفتحلك خانة تكتب فيها التوكن. الصق التوكن وادوس Enter. التوكن بيتشفر جوه Cloudflare
ومش بيظهر في الريبو ولا في أي ملف.

اختياري بس مستحسن: سر للـ webhook عشان محدش يقدر يبعت تحديثات مزيفة للـ Worker:

```bash
openssl rand -hex 32
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
```

(الصق الناتج من أول أمر لما الخانة تفتح. احتفظ بيه، هتحتاجه في خطوة 5.)

### 4) انشر

```bash
npx wrangler deploy
```

هيطبعلك رابط زي:

```
https://telegram-free-ai-bot.<اسم-حسابك>.workers.dev
```

افتح الرابط في المتصفح: لازم ترجع لك JSON فيه `"ok": true` و`"token_configured": true`.
لو `token_configured` بـ `false`، يبقى خطوة 3 مظبطتش.

### 5) اربط الـ webhook

خد الرابط من خطوة 4 وحط `/telegram/webhook` في آخره:

```bash
export BOT_TOKEN='التوكن-بتاعك'
export WORKER_URL='https://telegram-free-ai-bot.<اسم-حسابك>.workers.dev'
export HOOK_SECRET='السر-اللي-عملته-في-خطوة-3'

curl -s "https://api.telegram.org/bot$BOT_TOKEN/setWebhook" \
  -d "url=$WORKER_URL/telegram/webhook" \
  -d "secret_token=$HOOK_SECRET" \
  -d "drop_pending_updates=true"
```

لازم ترجع `{"ok":true,"result":true,"description":"Webhook was set"}`.

للتأكد:

```bash
curl -s "https://api.telegram.org/bot$BOT_TOKEN/getWebhookInfo"
```

لازم تلاقي `"url"` هو رابط الـ Worker، و`"last_error_message"` مش موجود أو فاضي.

### 6) جرّب

افتح البوت في تيليجرام، ابعت `/start`، وبعدها أي سؤال. جرّب `/model` كمان.

---

## خطوات اختيارية (بتخلي البوت أقوى)

### أ) ذاكرة دائمة للسياق واختيار الموديل

من غيرها البوت شغال عادي، بس السياق بيضيع لما الـ Worker يعيد التشغيل.

```bash
npx wrangler kv namespace create STATE
```

هيطبعلك `id`. افتح `wrangler.toml` وشيل علامات التعليق عن:

```toml
[[kv_namespaces]]
binding = "STATE"
id = "<الـ id اللي طلعلك>"
```

وبعدها `npx wrangler deploy` تاني.

### ب) مسار بديل حقيقي بنماذج مفتوحة (موصى بيه)

Cloudflare Workers AI بيشتغل من غير أي مفتاح على حسابك، وعنده حصة مجانية يومية.
شيل التعليق عن السطور دي في `wrangler.toml`:

```toml
[ai]
binding = "AI"
```

وبعدها `npx wrangler deploy`. البوت هيلاقي الربط لوحده ويستخدم `Llama 3.3 70B` كمسار تاني،
وهتلاقي `workers-ai` ظهر في `/model`.

### ج) مسار خارجي (OpenAI-compatible)

لو حبيت تضيف مزود تاني أو Ollama على جهازك:

```bash
npx wrangler secret put OPENAI_COMPAT_URL      # مثال: https://api.groq.com/openai/v1/chat/completions
npx wrangler secret put OPENAI_COMPAT_MODEL    # مثال: llama-3.3-70b-versatile
npx wrangler secret put OPENAI_COMPAT_KEY      # لو المزود محتاج مفتاح
```

---

## الأوامر

| الأمر | بيعمل إيه |
|---|---|
| `/start` | رسالة ترحيب + قائمة الأوامر |
| `/model` | زراير تختار منها الموديل |
| `/reset` | يمسح سياق المحادثة |
| `/about` | المسارات الشغالة دلوقتي وحدودها |
| `/help` | المساعدة |

## إعدادات في `wrangler.toml`

| المتغير | الافتراضي | معناه |
|---|---|---|
| `DEFAULT_MODEL` | `auto` | الموديل الابتدائي (`auto` = سلسلة البدائل) |
| `MAX_HISTORY_MESSAGES` | `8` | عدد الرسايل اللي بتتحفظ كسياق |
| `SHOW_DIAGNOSTICS` | `0` | لو `1`، بيضيف تفاصيل فشل كل مسار تحت رسالة الخطأ |

## اختبار محلي من غير توكن

```bash
npm test
```

بيعمل سيرفر وهمي مكان تيليجرام، ويجرب: `/start`، `/model`، اختيار موديل، تجاهل التحديث المكرر،
رد حقيقي من المسار المجاني، ورسالة الخطأ لما كل المسارات تقع.

## لو حصلت مشكلة

| الأعراض | السبب المحتمل | الحل |
|---|---|---|
| البوت ساكت خالص | الـ webhook مش متظبط | `getWebhookInfo` وشوف `last_error_message` |
| `403 forbidden` في لوج الـ Worker | السر مش مطابق | نفس `secret_token` في `setWebhook` ونفس الـ secret في الـ Worker |
| "كل المسارات المجانية مشغولة" | تعديت حد Pollinations أو رصيد llm7 | استنى دقيقة، أو اربط Workers AI |
| `token_configured: false` | التوكن مش متسجل | `npx wrangler secret put TELEGRAM_BOT_TOKEN` |
| ردود بتتقطع | حد الرد 1500 توكن على المسار المجاني | اسأل في حدود أقصر |

لمتابعة اللوج لحظة بلحظة:

```bash
npx wrangler tail
```

## ملاحظات

- **الخصوصية:** رسايلك بتروح لخدمات مجانية بتاعة أطراف تالتة (Pollinations / llm7 / Cloudflare).
  متبعتش حاجة حساسة.
- **الأسرار:** التوكن وسر الـ webhook بيتخزنوا كـ Secrets في Cloudflare بس. مفيش أي مفتاح مكتوب في الكود.
- **الترخيص:** MIT.

## الترخيص

MIT، شوف ملف `LICENSE`.
