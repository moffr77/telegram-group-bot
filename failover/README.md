# A second host, and a watchdog that moves the webhook

The bot runs on one Cloudflare Worker. If that Worker stops answering, nothing
tells anyone and the group goes quiet. This folder adds the missing pieces:

1. **A second host** running the same `index.js` on a runtime that is not
   Cloudflare.
2. **One store** both hosts read and write, so settings, warnings, mutes, notes,
   reminders, points and the message log are the same on either host.
3. **A watchdog** that probes the primary, moves the Telegram webhook to the
   healthy host, and moves it back when the primary recovers.

```
              Telegram
                 │  one webhook URL
                 ▼
        ┌──────────────────┐        ┌──────────────────┐
        │  Cloudflare      │        │  second host     │
        │  Worker (primary)│        │  (Deno / Node)   │
        │  index.js        │        │  index.js        │
        └────────┬─────────┘        └────────┬─────────┘
                 │   env.STATE               │  env.STATE
                 └───────────┬───────────────┘
                             ▼
                   one store both can reach
                (Cloudflare KV over REST, or a repo)

     watchdog (on the second host, or its own cron):
       probe primary /health  →  after 2 failures: setWebhook(second host)
       probe primary /health  →  after 3 successes: setWebhook(primary)
```

## Why the shape is what it is

- **The watchdog cannot live on Cloudflare.** A watchdog inside the thing that
  failed reports nothing. It runs on the second host (`deno-entry.js`) or on its
  own scheduler (`watchdog-cron.mjs`).
- **The webhook is the switch.** Telegram delivers each update to exactly one
  URL, so a switch cannot make two hosts answer the same message. The window
  where a message could be missed is the gap between the primary dying and the
  watchdog's second failed probe, which is one probe interval (a minute).
- **Sweeps run only on the active host.** The second host's cron checks the
  store's `wd:active` key and does nothing while the primary is serving, so a
  group never gets two digests, two reminders or two quiz questions.
- **The store is shared, not synced.** There is no copy to drift: both hosts
  read and write the same keys. `settings.js`, `cache.js` and the reminder sweep
  already cache reads in process memory for a short while, so the extra round
  trip is not paid on every message.

## Store options, and what each one costs

| Store | Free limits that matter | Notes |
| --- | --- | --- |
| Cloudflare KV over its REST API (`STATE_DRIVER=cfkv`) | 100,000 reads/day, 1,000 writes/day, 1,000 deletes/day, 1,000 lists/day, 1 GB | The Worker's own namespace. Nothing to migrate, nothing to keep in sync. Needs a Cloudflare API token with *Account → Workers KV Storage → Edit*. Reads inside a single Worker invocation are capped at 1,000. |
| Private repo as a key/value store (`STATE_DRIVER=github`) | 5,000 authenticated API requests/hour, 100 MB per file | No new account and no new terms: the bot owner already has the account. It has to be a **private** repo (the bot repo is public, so state must not live there), and the token needs Contents: Read and write on it. Slower (one round trip per operation, and every write is a commit), so it is the option of last resort. |
| Shared directory (`STATE_DRIVER=file`) | none | Local tests, or a host with a real disk. |
| Memory (`STATE_DRIVER=memory`) | none | Tests only. Loses everything on restart. |

A plain conversation costs about **5 reads and 0.2 writes per message** (measured
by `local-test.mjs`: 103 reads, 4 writes per 20 plain messages). On Cloudflare KV
that is well inside the free daily allowance; on a repo store it is about 1,000
messages an hour before the API rate limit is the wall.

## Second host: Deno Deploy

Free plan, no card: 1,000,000 requests/month, 20 GiB egress, 10 hours of active
CPU, 1 GiB KV, 10 apps, up to 10 cron jobs per revision. Each cron run counts as
one inbound request. `Deno.cron` is included on free organisations.

1. Create the app from this repository (entry point `failover/deno-entry.js`).
2. Set the secrets:

   | Variable | What it is |
   | --- | --- |
   | `TELEGRAM_BOT_TOKEN` | the bot token |
   | `TELEGRAM_WEBHOOK_SECRET` | the same secret the primary checks; the watchdog sends it on every `setWebhook` |
   | `GROQ_API_KEY`, `GEMINI_API_KEY` | optional, the model chain |
   | `TTS_CHECK_KEY` | optional, owner routes |
   | `STATE_DRIVER` | `cfkv` or `github` |
   | `CF_ACCOUNT_ID`, `CF_KV_NAMESPACE_ID`, `CF_API_TOKEN` | for `cfkv` |
   | `GH_OWNER`, `GH_REPO`, `GH_TOKEN`, `GH_BRANCH` | for `github` |
   | `PRIMARY_BASE` | `https://telegram-group-bot.m15868473.workers.dev` |
   | `FALLBACK_BASE` | the deployment's own URL, no trailing slash |

3. The app serves `/health` and `/telegram/webhook`, runs the sweeps once a
   minute while it is the active host, and runs the watchdog once a minute.

`STATE_DRIVER=cfkv` is the one to use when a Cloudflare API token is available:
it is the same namespace the Worker is bound to, so the switch changes nothing
about the data.

## Watchdog on its own

Any scheduler that can run a command every minute can host the watchdog:

```bash
STATE_DRIVER=cfkv CF_ACCOUNT_ID=... CF_KV_NAMESPACE_ID=... CF_API_TOKEN=... \
PRIMARY_BASE=https://telegram-group-bot.m15868473.workers.dev \
FALLBACK_BASE=https://<fallback-host> \
TELEGRAM_BOT_TOKEN=... TELEGRAM_WEBHOOK_SECRET=... \
node failover/watchdog-cron.mjs
```

It prints one JSON line per run: both probe results, the decision, the reason,
and the webhook URL it read back from Telegram.

Rules it follows:

- move off the primary only after `failAfter` (2) failed probes **and** the
  fallback answering its own `/health`;
- move back only after `recoverAfter` (3) good probes in a row;
- never flip twice inside `minSecondsBetweenFlips` (150 s);
- read `getWebhookInfo` after every change, and repair the webhook if something
  else moved it;
- keep `allowed_updates` (`message`, `callback_query`, `my_chat_member`,
  `chat_member`) on every `setWebhook`, because Telegram resets it to every type
  when the parameter is omitted.

## What is tested

`node failover/test/sim.mjs` (23 checks) runs the real `index.js` in two
processes that share one store, against a mock Telegram that delivers each
update to whichever webhook URL is registered:

- an admin turns anti-link off, saves a note, mutes a member and sets a reminder
  on the primary;
- the primary process is killed, and one failed probe is **not** enough to move;
- the second probe moves the webhook, and the store records the fallback as the
  active host;
- the next message is answered by the fallback, exactly once, and the delivery
  went to one host only;
- the setting, the note, the mute and the reminder are all still there, and the
  reminder still fires from the fallback's sweep;
- the primary comes back, three good probes move the webhook back, and the note
  is still there.

The repository's own suite (`node local-test.mjs`) still passes unchanged.

Also run by hand, against real infrastructure:

- `failover/deno-entry.js` boots on Deno 2.9 (`deno run -A --unstable-cron`),
  serves `/health`, accepts a webhook POST carrying the right
  `x-telegram-bot-api-secret-token` (200) and rejects a wrong one (403), writes
  to the shared store, and calls the real `api.telegram.org` (the reply to a
  made-up chat id came back `400 chat not found`, which is the proof the request
  left the process).
- `githubDriver` against the real GitHub API: put, get, list and delete of an
  Arabic value with a TTL, on a throwaway branch that was deleted afterwards.

## Before this can go live

Three things are needed, and none of them can be done from inside the code:

1. **A second host account.** Deno Deploy's free plan needs a sign-in, and a
   sign-in means accepting their terms on the bot owner's account.
2. **A Cloudflare API token** (Account → Workers KV Storage → Edit) so the
   second host can read and write the Worker's own namespace.
3. **The webhook secret has to be rotated.** It is a Worker secret: it can be
   written, never read back. A watchdog that calls `setWebhook` has to send the
   same `secret_token` the primary checks, and leaving it out makes Telegram
   stop sending the header, which makes the primary answer 403 to every update.
   So the sequence is: set a new `TELEGRAM_WEBHOOK_SECRET` on the Worker, put the
   same value on the second host and the watchdog, then `setWebhook` with it.
   Skipping this is why the live webhook has not been moved yet.

## Residual risk, honestly

- **A Cloudflare-wide outage also takes the Cloudflare KV store with it** when
  `STATE_DRIVER=cfkv`. The fallback keeps answering, but reads that miss its
  in-process cache fall back to defaults until the store is reachable again.
  `STATE_DRIVER=github` does not have this hole, at the cost of latency.
- **One probe interval of blind time.** An update Telegram sends while the
  webhook still points at the dead host is retried by Telegram, and lands on the
  new URL once the switch happens, but only for a short while.
- **The watchdog is a single point of failure itself.** If it stops, the bot
  keeps working on whichever host the webhook points at, but a later failure is
  not detected. Two watchdogs would fight over the webhook; the cooldown and the
  drift repair are what keep one honest.
- **The repo store writes a commit per key change.** It is inside the free API
  allowance for this bot's write volume, but the history grows.
- **The second host is only as good as its free tier.** Deno Deploy's free plan
  gives 10 hours of active CPU a month; the sweeps are the main consumer, and
  they only run while the second host is the active one.
