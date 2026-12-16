# asist

Personal assistant for a small circle: once a day it reads public Telegram channels of travel operators, covers ALL their news (not only the headlines; ordered critical, important, regular, with promos last), and sends a Ukrainian text list with links to a list of Telegram chats. Optional audio digest (Google Cloud WaveNet) behind `DIGEST_AUDIO`.

```
cron-job.org --(daily, Bearer secret)--> Vercel /api/digest
  -> scrape t.me/s/<channel> -> OpenRouter digest -> your bot -> your chat   (Google Cloud WaveNet MP3 only with DIGEST_AUDIO=1)
```

No database. Hosting is Vercel only; scheduling is cron-job.org.

## Environment variables

| Name | Purpose |
|---|---|
| `OPENROUTER_API_KEY` | OpenRouter key — the digest and the teleprompter replies (text). Paste it in Vercel → Settings → Environment Variables |
| `OPENROUTER_MODEL` | Optional; default `deepseek/deepseek-v4-flash-0731` (e.g. `google/gemini-2.5-flash` for the old behaviour) |
| `OPENROUTER_PROVIDER_SORT` | Optional; `price` (default — cheapest host that supports JSON mode), `throughput` or `latency` |
| `DIGEST_AUDIO` | Optional; `1`/`true`/`yes`/`on` also generates and sends the spoken digest. Off by default — the digest is delivered as text only |
| `GCP_PROJECT_ID`, `GCP_PROJECT_NUMBER`, `GCP_SERVICE_ACCOUNT_EMAIL`, `GCP_WORKLOAD_IDENTITY_POOL_ID`, `GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID` | Google Cloud Text-to-Speech access via Vercel OIDC; only needed when `DIGEST_AUDIO` is enabled |
| `TELEGRAM_BOT_TOKEN` | Your own bot from @BotFather |
| `TELEGRAM_CHAT_IDS` | Comma separated chat ids of everyone who receives the digest; the first is the owner and also gets failure notices (`TELEGRAM_CHAT_ID` with one id still works) |
| `CRON_SECRET` | Shared secret; cron-job.org sends `Authorization: Bearer <CRON_SECRET>` |
| `DIGEST_CHANNELS` | Optional comma list, overrides `src/channels.ts` |

Websites (WordPress, read via `/wp-json/wp/v2/posts`) are listed in `src/sites.ts` (`DEFAULT_SITES`, currently avianews.com); each article is treated like one channel post and cited with its own URL.


## Setup
1. Create a bot with @BotFather. Every recipient opens it and sends `/start` (Telegram bots cannot message people first).
2. Locally: put `TELEGRAM_BOT_TOKEN` in `.env.local`, run `npm run chat-id`, copy the printed `TELEGRAM_CHAT_IDS` line. To add a person later: they send `/start`, you rerun it (updates stay ~24 h) and append their id.
3. In Vercel set `OPENROUTER_API_KEY`, `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_IDS` (`vercel env add` or dashboard), then redeploy. For the audio digest, set `DIGEST_AUDIO=1`, configure Google Cloud Workload Identity Federation and the `GCP_*` variables above; no long-lived service-account key is needed.
4. On cron-job.org create a job: `POST https://<your-domain>/api/digest`, header `Authorization: Bearer <CRON_SECRET>`, daily at the time you want. The endpoint answers `202` immediately and finishes in the background (1-3 min); failures are sent to your chat.

Google Cloud setup for speech (only needed with `DIGEST_AUDIO=1`): enable `texttospeech.googleapis.com`; create a Workload Identity Federation pool/provider for Vercel with issuer `https://oidc.vercel.com/nikita-bryndaks-projects`, audience `https://vercel.com/nikita-bryndaks-projects`, and a provider condition restricted to `owner:nikita-bryndaks-projects:project:asist:environment:production`. Grant the dedicated service account `roles/serviceusage.serviceUsageConsumer`, and grant that Vercel principal `roles/iam.workloadIdentityUser` on the service account. Set the five `GCP_*` variables above in Vercel. [Vercel–GCP OIDC setup](https://vercel.com/docs/oidc/gcp).

## Endpoint
`POST|GET /api/digest[?hours=24][&sync=1][&day=YYYY-MM-DD]`: `hours` 1-72; `sync=1` runs inline and returns the summary as JSON (use it to test with curl, it can take up to ~3 minutes).
`day` rebuilds that whole Kyiv calendar day (DST-aware: 23, 24 or 25 h) as if it were today's run: same pipeline, the day's headline, stored under `digest/<day>.json`, delivered now. The day must already be over.

## Completeness: every post, no omissions
Every post scraped from every channel is summarized in the report — no deduplication, no filtering, no input caps that drop posts. Posts are split into batches (one model call per batch) so the output budget never forces a drop; after each pass the cited post ids are checked against the input, uncovered posts are asked about again (repair rounds), and any post the model still ignores gets a deterministic item with its verbatim text and source link. A post with no text (media only) still gets its own item, and long text blocks are split across messages instead of being cut off.
Two deliberate tradeoffs keep that promise honest: if any channel cannot be read completely, the whole run fails loudly (the owner gets a failure notice naming the channel) instead of delivering a partial digest; and a truncated model answer fails the run rather than silently shortening the input. A failed useful/offer selection, by contrast, never loses the news itself.

## Delivery: text, audio only with DIGEST_AUDIO
Every daily run delivers the text list with links to every recipient in `TELEGRAM_CHAT_IDS`. With `DIGEST_AUDIO` enabled the same run also generates the audio digest with Google Cloud TTS and sends it first. A TTS failure does not stop delivery — the text digest still goes out, and a quota failure adds a notice for everyone.
`/start` (any slash command) replies with a short help: the digest arrives as text with links, and news numbers can be typed for teleprompter text.


## Carousel: ⬅️ Назад / ✅ Так / Далі ➡️
The digest arrives as ONE message showing one item at a time: the useful item, the best offer, then every news item (numbered like the typed-number replies). ⬅️ / ➡️ edit that message to the previous / next item (wrapping around); ✅ saves the current item for that person. Old digest messages keep working: each button carries the Kyiv day, and the press is answered from `digest/<day>.json`.
- ✅ writes one row per person and item to Neon Postgres (`yes_clicks`, created automatically). Pressing ✅ again on the same item changes nothing. The row keeps the digest text (`title`, `summary`, `action`, links) and the original post text, fetched from the item's source links right after the press (`t.me/<channel>/<n>?embed=1`; avianews via `/wp-json/wp/v2/posts/<id>`). `original_status` is `ok`, `partial` (some of several posts failed), `failed` or `pending`.
- The buttons are only sent when they can work: the digest is stored AND the webhook receives button presses (`callback_query`). Until `POST /api/setup` has run, the old full text list is sent instead.
- Hermes reads and edits the presses through `/api/clicks` with `Authorization: Bearer <HERMES_API_TOKEN>`:
  - `GET /api/clicks?after_id=0&limit=100[&day=YYYY-MM-DD]` → `{ items, next_after_id }` (oldest first, for incremental sync)
  - `GET /api/clicks?id=N`, `DELETE /api/clicks?id=N`
  - `PATCH /api/clicks?id=N` with JSON `{ title?, summary?, action?, original_text?, original_status?, original_error?, note? }`
  - `POST /api/clicks?id=N&action=refetch` fetches the original text again
- Setup once: in Vercel connect a Neon database (Storage → Create → Neon; it sets `DATABASE_URL`), add `HERMES_API_TOKEN`, redeploy, then `curl -X POST -H "Authorization: Bearer <HERMES_API_TOKEN>" https://<domain>/api/setup` — it creates the table and re-registers the webhook with `allowed_updates=["message","callback_query"]`. `GET /api/setup` shows the webhook and database state.

## Replies: typed news numbers
After each digest the bot closes with `🔴 Найважливіше: 1, 3` (the critical, else important, item numbers) and asks for news numbers so it can send a short text for a post. The director types them (`1`, `1 2 5 19`, `1,3,6`); the bot answers with the teleprompter text (at most 180 characters) about each named item. Voice notes are not processed — the bot replies asking for typed numbers instead.
- The digest is stored as `digest/<Kyiv date>.json` in a private Vercel Blob store (`BLOB_STORE_ID` connected to the project; the function uses OIDC, no read-write token). A storage failure does not stop the digest; the number prompt is then not sent.
- Webhook: `POST /api/telegram` checks `X-Telegram-Bot-Api-Secret-Token` against `TELEGRAM_WEBHOOK_SECRET`. Register once with `https://api.telegram.org/bot<TOKEN>/setWebhook`: `url=https://<domain>/api/telegram`, `secret_token=<TELEGRAM_WEBHOOK_SECRET>`, `allowed_updates=["message","callback_query"]` (or simply `POST /api/setup`, see Carousel).

## Local
```
npm install
npm test
npm run digest:local        # real run against .env.local, sends to every id in TELEGRAM_CHAT_IDS
npx tsx scripts/compare-models.ts 2026-10-23 deepseek/deepseek-v4-flash-0731 google/gemini-2.5-flash   # offline digest, sends nothing
```

## Limits
- Only public channels with web preview. Instagram and private chats are not readable.
- Photos/videos in posts are not analysed, only text.
- Text generation goes through OpenRouter (one key, `OPENROUTER_API_KEY`); speech uses Google Cloud Text-to-Speech voice `uk-UA-Wavenet-B` (female). URLs are removed from audio input only; message links remain in the text digest.
- WaveNet includes 4 million characters per month; usage above that is currently $4 per million characters. [Google Cloud pricing](https://cloud.google.com/text-to-speech/pricing). Quota failures leave the text digest delivered and send a notice.
- The spoken script is not capped: it reads every news item, so audio length follows the day's volume (roughly 5-15 min). `maxDuration` is 300 s, so a very long script could time out.
