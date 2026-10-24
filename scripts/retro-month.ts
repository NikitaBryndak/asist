/**
 * One-off ops tool: generate and send a per-day digest for every full calendar day of a past month (Kyiv time).
 * Scrapes every channel once back to the start of the month, then builds one Gemini digest + TTS per day.
 * Usage: OPENROUTER_API_KEY=... TELEGRAM_BOT_TOKEN=... TELEGRAM_CHAT_IDS=... npx tsx scripts/retro-month.ts 2026-10
 */
import { scrapeChannel } from "../src/scrape.js";
import { resolveChannels } from "../src/channels.js";
import { buildDigest, type DigestInputPost } from "../src/digest.js";
import { formatAudioCaption, formatLinksMessages } from "../src/format.js";
import { speak } from "../src/tts.js";
import { sendAudioFile, sendText } from "../src/telegram.js";
import { resolveRecipients } from "../src/recipients.js";
import { getModes } from "../src/prefs.js";

const KYIV = "Europe/Kyiv";

const arg = process.argv[2];
if (!arg || !/^\d{4}-(0[1-9]|1[0-2])$/.test(arg)) {
    console.error("Usage: npx tsx scripts/retro-month.ts YYYY-MM  (e.g. 2026-10)");
    process.exit(1);
}
const [year, month] = arg.split("-").map(Number);
const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
// One full day before the UTC start of the month — always before local midnight on day 1 (Kyiv is UTC+2/+3).
const SINCE_MS = Date.parse(`${arg}-01T00:00:00Z`) - 86_400_000;

function kyivDay(ms: number): string {
    return new Date(ms).toLocaleDateString("sv-SE", { timeZone: KYIV }); // "2026-10-05"
}

const channels = resolveChannels();
console.log(`[retro] ${arg}: scraping ${channels.length} channels back to day 1 (deep pagination)…`);
const byDay = new Map<string, DigestInputPost[]>();
let totalPosts = 0;
for (const channel of channels) {
    const result = await scrapeChannel(channel, SINCE_MS, 80);
    if (result.error) {
        console.log(`[retro]   ${channel}: FAILED — ${result.error}`);
        continue;
    }
    totalPosts += result.posts.length;
    for (const post of result.posts) {
        const day = kyivDay(Date.parse(post.date));
        if (!day.startsWith(arg)) continue;
        const list = byDay.get(day) ?? [];
        list.push({ ...post, label: channel });
        byDay.set(day, list);
    }
    console.log(`[retro]   ${channel}: ${result.posts.length} posts since day 1`);
}
console.log(`[retro] total ${arg} posts collected: ${totalPosts}`);

const recipients = resolveRecipients();
const modes = await getModes(recipients);
const voiceRecipients = recipients.filter((chatId) => modes.get(chatId) === "voice");
const summary: Array<{ day: string; posts: number; news?: number; audioOk?: boolean; error?: string }> = [];

for (let d = 1; d <= daysInMonth; d += 1) {
    const day = `${arg}-${String(d).padStart(2, "0")}`;
    const posts = byDay.get(day);
    if (!posts || posts.length === 0) {
        console.log(`[retro] ${day}: no posts, skipped`);
        summary.push({ day, posts: 0 });
        continue;
    }
    const pretty = new Date(`${day}T12:00:00Z`).toLocaleDateString("uk-UA", { day: "numeric", month: "long", timeZone: KYIV });
    try {
        console.log(`[retro] ${day}: digesting ${posts.length} posts…`);
        const digest = await buildDigest(posts, 24, `за ${pretty}`, pretty);
        let audioOk = false;
        if (digest.script && voiceRecipients.length > 0) {
            try {
                const speech = await speak(digest.script);
                for (const chatId of voiceRecipients) {
                    await sendAudioFile(chatId, speech.mp3, {
                        filename: `digest-${day}.mp3`,
                        title: `Головне за ${pretty}`,
                        performer: "Asist",
                        durationSec: speech.durationSec,
                        caption: formatAudioCaption(digest),
                    });
                }
                audioOk = true;
            } catch (error) {
                console.log(`[retro] ${day}: TTS failed (${error instanceof Error ? error.message : String(error)}), sending text only`);
            }
        }
        for (const chatId of recipients) {
            for (const text of formatLinksMessages(digest)) await sendText(chatId, text);
        }
        console.log(`[retro] ${day}: sent (${digest.news.length} news, audio=${audioOk})`);
        summary.push({ day, posts: posts.length, news: digest.news.length, audioOk });
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.log(`[retro] ${day}: FAILED — ${message}`);
        try { await sendText(recipients[0], `⚠️ Ретро-дайджест за ${pretty} не створено: ${message.slice(0, 500)}`); } catch { /* ignore */ }
        summary.push({ day, posts: posts.length, error: message });
    }
}

console.log("\n[retro] SUMMARY");
for (const row of summary) console.log(JSON.stringify(row));
