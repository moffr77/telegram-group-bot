# Per-command answer source

Generated from the source of the 38 registered commands. `local` = never leaves the Worker. `cached` = goes through the KV cache (getJson/fetchJson), TTL shown. `live` = must ask a service every time, so it fails if that service fails.

| command | file | source | why |
| --- | --- | --- | --- |
| base64 | toolkit.js | local |  |
| calc | toolkit.js | local |  |
| color | toolkit.js | local |  |
| decrypt | toolkit.js | local |  |
| encrypt | toolkit.js | local |  |
| json | toolkit.js | local |  |
| pass | toolkit.js | local |  |
| periodic | toolkit-media.js | local |  |
| ping | toolkit.js | local |  |
| pomodoro | toolkit.js | local |  |
| status | toolkit.js | local |  |
| timer | toolkit.js | local |  |
| timezone | toolkit.js | local |  |
| todo | toolkit.js | local |  |
| convert | toolkit.js | cached | default 10 min |
| distance | toolkit-media.js | cached | default 10 min |
| ebook | toolkit-media.js | cached | book, 1 day |
| fact | toolkit.js | cached | default 10 min |
| github | toolkit-media.js | cached | github, 30 min |
| holiday | toolkit-media.js | cached | public holidays, 1 day |
| ip | toolkit.js | cached | default 10 min |
| lyrics | toolkit-media.js | cached | lyrics, 7 days |
| quake | toolkit-media.js | cached | quakes, 5 min |
| quote | toolkit.js | cached | quote, 1 h |
| rdap | toolkit.js | cached | default 10 min |
| recipe | toolkit-media.js | cached | recipe, 1 day |
| steam | toolkit-media.js | cached | steam app, 1 day |
| stock | toolkit-media.js | cached | stock quote, 5 min |
| sun | toolkit-media.js | cached | sun times, 6 h |
| synonym | toolkit.js | cached | dictionary, 7 days |
| wiki | toolkit.js | cached | default 10 min |
| arxiv | toolkit-media.js | live | export.arxiv.org |
| graph | toolkit-media.js | live | quickchart.io |
| map | toolkit-media.js | live | www.openstreetmap.org |
| news | toolkit-media.js | live | news.google.com |
| qr | toolkit.js | live | api.qrserver.com |
| unshort | toolkit.js | live | a service |
| define | ? | unclassified | block not found by the scanner |

Totals: 14 local, 17 cached, 6 live, 1 unclassified.
