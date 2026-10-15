# asist

Personal assistant for one person: once a day it reads public Telegram channels of travel operators, picks the headline news (no discounts or ads), and sends a Ukrainian audio digest plus a text list with links to a single Telegram chat.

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
| `TELEGRAM_CHAT_ID` | Your private chat with that bot (the only recipient) |
| `CRON_SECRET` | Shared secret; cron-job.org sends `Authorization: Bearer <CRON_SECRET>` |
| `DIGEST_CHANNELS` | Optional comma list, overrides `src/channels.ts` |
| `ASIST_TTS_MODEL`, `ASIST_TTS_VOICE` | Optional; default `gemini-2.5-pro-preview-tts` / `Kore` |

## Setup
1. Create a bot with @BotFather, message it once (`/start`).
2. Locally: put `TELEGRAM_BOT_TOKEN` in `.env.local`, run `npm run chat-id`, copy the printed `TELEGRAM_CHAT_ID`.
3. In Vercel (Project -> Settings -> Environment Variables, or `vercel env add`) set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`, then redeploy.
4. On cron-job.org create a job: `POST https://<your-domain>/api/digest`, header `Authorization: Bearer <CRON_SECRET>`, daily at the time you want. The endpoint answers `202` immediately and finishes in the background (1-3 min); failures are sent to your chat.

## Endpoint
`POST|GET /api/digest[?hours=24][&sync=1]`: `hours` 1-72; `sync=1` runs inline and returns the summary as JSON (use it to test with curl, it can take up to ~3 minutes).

## Local
```
npm install
npm test
npm run digest:local        # real run against .env.local, sends to TELEGRAM_CHAT_ID
```

## Limits
- Only public channels with web preview. Instagram and private chats are not readable.
- Photos/videos in posts are not analysed, only text.
- `gemini-2.5-pro-preview-tts` is a preview model; set `ASIST_TTS_MODEL` if it changes.
