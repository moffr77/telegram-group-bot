"""voice-render.py
Renders the canned voice lines on the build host, where the Edge neural voices
answer. One opus file per line per language, named by the hash the Worker looks
up. Re-running only renders what is missing, so a changed line is the only one
that costs a call.

    python3 voice-render.py [--lines /tmp/voice-lines.json] [--out /tmp/voice-audio] [--only ar]
"""

import argparse
import asyncio
import hashlib
import json
import os
import subprocess
import sys

import edge_tts

VOICES = {
    "en": "en-US-AvaMultilingualNeural",
    "ar": "ar-EG-SalmaNeural",
    "es": "es-ES-ElviraNeural",
    "fr": "fr-FR-DeniseNeural",
    "de": "de-DE-KatjaNeural",
    "pt": "pt-BR-FranciscaNeural",
    "ru": "ru-RU-SvetlanaNeural",
    "tr": "tr-TR-EmelNeural",
    "hi": "hi-IN-SwaraNeural",
    "id": "id-ID-GadisNeural",
}


def clip_hash(lang: str, text: str) -> str:
    return hashlib.sha1((lang + "\n" + text).encode("utf-8")).hexdigest()[:12]


async def render(lang: str, text: str, path: str, sem: asyncio.Semaphore) -> tuple:
    mp3 = path[:-4] + ".mp3"
    async with sem:
        try:
            # A touch slower than default: these are short lines, not headlines.
            await edge_tts.Communicate(text, VOICES[lang], rate="-8%").save(mp3)
            subprocess.run(
                ["ffmpeg", "-y", "-loglevel", "error", "-i", mp3,
                 "-c:a", "libopus", "-b:a", "16k", "-ac", "1", "-ar", "24000", path],
                check=True,
            )
            os.remove(mp3)
            return (lang, clip_hash(lang, text), os.path.getsize(path), None)
        except Exception as exc:  # noqa: BLE001 - report and keep going
            return (lang, clip_hash(lang, text), 0, str(exc)[:120])


async def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--lines", default="/tmp/voice-lines.json")
    ap.add_argument("--out", default="/tmp/voice-audio")
    ap.add_argument("--only", default="")
    ap.add_argument("--concurrency", type=int, default=6)
    args = ap.parse_args()

    lines = json.load(open(args.lines, encoding="utf-8"))
    jobs = []
    for _line, per_lang in lines.items():
        for lang, text in per_lang.items():
            if args.only and lang != args.only:
                continue
            folder = os.path.join(args.out, lang)
            os.makedirs(folder, exist_ok=True)
            path = os.path.join(folder, clip_hash(lang, text) + ".ogg")
            if os.path.exists(path) and os.path.getsize(path) > 0:
                continue
            jobs.append((lang, text, path))

    print(f"to render: {len(jobs)}")
    if not jobs:
        return 0

    sem = asyncio.Semaphore(args.concurrency)
    done = 0
    failed = []
    for coro in asyncio.as_completed([render(l, t, p, sem) for l, t, p in jobs]):
        lang, _h, size, err = await coro
        done += 1
        if err:
            failed.append((lang, err))
        if done % 100 == 0:
            print(f"  {done}/{len(jobs)}")

    total = 0
    for root, _dirs, files in os.walk(args.out):
        for name in files:
            total += os.path.getsize(os.path.join(root, name))
    print(f"rendered {len(jobs) - len(failed)} clips, failed {len(failed)}")
    for lang, err in failed[:5]:
        print(f"  fail {lang}: {err}")
    print(f"audio on disk: {total} bytes ({total / 1024 / 1024:.2f} MB)")
    return 0 if not failed else 1


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
