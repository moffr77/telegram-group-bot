#!/usr/bin/env python3
"""Fill i18n-cache.json with translations of every key, via the free Google
endpoint the bot already uses for voice. Resumable: rerun until it says done."""
import json, os, re, sys, time, urllib.parse, urllib.request
from concurrent.futures import ThreadPoolExecutor

LANGS = ["ar", "es", "fr", "de", "pt", "ru", "tr", "hi", "id"]
WORKER = "https://telegram-group-bot.m15868473.workers.dev"
TTS_KEY = open("/tmp/ttskey").read().strip() if os.path.exists("/tmp/ttskey") else ""


def worker_tr(lines, tl):
    """Fallback translator: the bot's own Worker, which holds a free Groq key."""
    if not TTS_KEY:
        return None
    payload = json.dumps({"lang": tl, "lines": lines}).encode()
    req = urllib.request.Request(f"{WORKER}/i18n-gen", data=payload,
                                 headers={"content-type": "application/json", "x-tts-key": TTS_KEY})
    try:
        with urllib.request.urlopen(req, timeout=25) as res:
            data = json.loads(res.read().decode())
        out = data.get("lines")
        return out if isinstance(out, list) and len(out) == len(lines) else None
    except Exception:
        return None
CACHE = "i18n-cache.json"
SEP = "\n\u00a7\u00a7\n"
budget = 85.0
for i, a in enumerate(sys.argv):
    if a == "--budget":
        budget = float(sys.argv[i + 1])

keys = json.load(open("/tmp/i18n-keys.json", encoding="utf-8"))
cache = json.load(open(CACHE, encoding="utf-8")) if os.path.exists(CACHE) else {}

def translate(text, tl, tries=3):
    url = "https://translate.googleapis.com/translate_a/single?" + urllib.parse.urlencode(
        {"client": "gtx", "sl": "en", "tl": tl, "dt": "t", "q": text})
    for attempt in range(tries):
        try:
            req = urllib.request.Request(url, headers={"user-agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=20) as res:
                data = json.loads(res.read().decode("utf-8"))
            return "".join(seg[0] for seg in data[0] if seg and seg[0])
        except Exception as exc:
            if "429" in str(exc) or "403" in str(exc):
                time.sleep(1.5 * (attempt + 1))
                continue
            time.sleep(0.4)
    return None

todo = [{"key": item["key"], "sample": item["sample"]} for item in keys]
start = time.time()
done = 0
lock = None

def work(job):
    key, sample = job
    row = cache.setdefault(key, {})
    missing = [code for code in LANGS if not row.get(code)]
    if not missing:
        return 0
    for code in missing:
        out = translate(sample, code)
        if out:
            row[code] = out
    return 1

# Batch by language so one request can carry several short lines.
batches = []
for code in LANGS:
    pending = [item for item in todo if not cache.get(item["key"], {}).get(code)]
    chunk, size = [], 0
    for item in pending:
        piece = item["sample"]
        if chunk and size + len(piece) > 1200:
            batches.append((code, chunk))
            chunk, size = [], 0
        chunk.append(item)
        size += len(piece) + 5
    if chunk:
        batches.append((code, chunk))

def save():
    json.dump(cache, open(CACHE, "w", encoding="utf-8"), ensure_ascii=False, indent=0)


def run_batch(batch):
    code, items = batch
    joined = SEP.join(item["sample"] for item in items)
    out = translate(joined, code)
    if out:
        parts = [p.strip() for p in re.split(r"\s*\u00a7\u00a7\s*", out)]
        if len(parts) == len(items):
            for item, part in zip(items, parts):
                cache.setdefault(item["key"], {})[code] = part
            return len(items)
    # The public endpoint throttles us from time to time; the Worker's own key
    # is the backup, in batches of forty.
    count = 0
    for start in range(0, len(items), 40):
        chunk = items[start:start + 40]
        got = worker_tr([item["sample"] for item in chunk], code)
        if got:
            for item, text in zip(chunk, got):
                cache.setdefault(item["key"], {})[code] = text
                count += 1
            continue
        for item in chunk:
            one = translate(item["sample"], code)
            if one:
                cache.setdefault(item["key"], {})[code] = one
                count += 1
    return count

with ThreadPoolExecutor(max_workers=10) as pool:
    futures = []
    for batch in batches:
        if time.time() - start > budget:
            break
        futures.append(pool.submit(run_batch, batch))
    for fut in futures:
        try:
            done += fut.result()
        except Exception:
            pass
        save()

json.dump(cache, open(CACHE, "w", encoding="utf-8"), ensure_ascii=False, indent=0)
total = len(keys) * len(LANGS)
filled = sum(1 for item in keys for code in LANGS if cache.get(item["key"], {}).get(code))
print(f"filled {filled}/{total} ({round(100*filled/total)}%) this run +{done} lines in {round(time.time()-start)}s")
