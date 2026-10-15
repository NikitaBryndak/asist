# asist

Personal assistant for a small circle: once a day it reads public Telegram channels of travel operators, picks the headline news (no discounts or ads), and sends a Ukrainian audio digest plus a text list with links to a list of Telegram chats.

```
cron-job.org --(daily, Bearer secret)--> Vercel /api/digest
  -> scrape t.me/s/<channel> -> Gemini digest -> Gemini TTS (MP3) -> your bot -> your chat
```

No database. Hosting is Vercel only; scheduling is cron-job.org.

## Environment variables

| Name | Purpose |
|---|---|
| `GEMINI_API_KEY` | Google AI key (digest + text-to-speech) |
| `TELEGRAM_BOT_TOKEN` | Your own bot from @BotFather |
| `TELEGRAM_CHAT_IDS` | Comma separated chat ids of everyone who receives the digest; the first is the owner and also gets failure notices (`TELEGRAM_CHAT_ID` with one id still works) |
| `CRON_SECRET` | Shared secret; cron-job.org sends `Authorization: Bearer <CRON_SECRET>` |
| `DIGEST_CHANNELS` | Optional comma list, overrides `src/channels.ts` |
| `ASIST_TTS_MODEL`, `ASIST_TTS_VOICE` | Optional; default `gemini-2.5-pro-preview-tts` / `Kore` |

## Setup
1. Create a bot with @BotFather. Every recipient opens it and sends `/start` (Telegram bots cannot message people first).
2. Locally: put `TELEGRAM_BOT_TOKEN` in `.env.local`, run `npm run chat-id`, copy the printed `TELEGRAM_CHAT_IDS` line. To add a person later: they send `/start`, you rerun it (updates stay ~24 h) and append their id.
3. In Vercel set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_IDS` (`vercel env add` or dashboard), then redeploy.
4. On cron-job.org create a job: `POST https://<your-domain>/api/digest`, header `Authorization: Bearer <CRON_SECRET>`, daily at the time you want. The endpoint answers `202` immediately and finishes in the background (1-3 min); failures are sent to your chat.

## Endpoint
`POST|GET /api/digest[?hours=24][&sync=1]`: `hours` 1-72; `sync=1` runs inline and returns the summary as JSON (use it to test with curl, it can take up to ~3 minutes).

## Local
```
npm install
npm test
npm run digest:local        # real run against .env.local, sends to every id in TELEGRAM_CHAT_IDS
```

## Limits
- Only public channels with web preview. Instagram and private chats are not readable.
- Photos/videos in posts are not analysed, only text.
- `gemini-2.5-pro-preview-tts` is a preview model; set `ASIST_TTS_MODEL` if it changes.
