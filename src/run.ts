import { resolveChannels } from "./channels.js";
import { buildDigest, type DigestInputPost } from "./digest.js";
import { formatAudioCaption, formatLinksMessages } from "./format.js";
import { resolveRecipients } from "./recipients.js";
import { scrapeChannels } from "./scrape.js";
import { sendAudioFile, sendText } from "./telegram.js";
import { speak, type SpeechResult } from "./tts.js";

export const DEFAULT_WINDOW_HOURS = 24;
export const MAX_WINDOW_HOURS = 72;

export interface RunSummary {
    channelsOk: number;
    channelsFailed: Array<{ channel: string; error: string }>;
    postCount: number;
    newsCount: number;
    audio: { ok: boolean; durationSec?: number; error?: string };
    deliveries: Array<{ chatId: string; ok: boolean; error?: string }>;
}

/**
 * Scrape channels -> Gemini digest -> Gemini TTS -> Telegram (audio, then text with links) to every recipient.
 * A TTS failure is not fatal: the text digest with links is still delivered.
 */
export async function runDigest(hours: number = DEFAULT_WINDOW_HOURS): Promise<RunSummary> {
    const recipients = resolveRecipients(); // fail fast, before spending scrape/Gemini time
    const scraped = await scrapeChannels(resolveChannels(), hours);
    const failed = scraped.filter((r) => r.error).map((r) => ({ channel: r.channel, error: r.error as string }));
    if (failed.length === scraped.length) {
        throw new Error(`Жоден канал не вдалося прочитати: ${failed.map((f) => `${f.channel}: ${f.error}`).join("; ")}`);
    }

    const posts: DigestInputPost[] = scraped
        .flatMap((r) => r.posts.map((p) => ({ ...p, label: r.channel })))
        .filter((p) => p.text.trim() || p.links.length > 0);
    if (posts.length === 0) throw new Error(`За останні ${hours} год у каналах немає постів`);

    const digest = await buildDigest(posts, hours);

    let speech: SpeechResult | null = null;
    let audio: RunSummary["audio"] = { ok: false, error: "немає тексту для озвучення" };
    if (digest.script) {
        try {
            speech = await speak(digest.script);
            audio = { ok: true, durationSec: speech.durationSec };
        } catch (error) {
            audio = { ok: false, error: error instanceof Error ? error.message : String(error) };
            console.error("[asist] TTS failed, sending text only:", audio.error);
        }
    }

    const messages = formatLinksMessages(digest);
    const caption = formatAudioCaption(digest);
    const filename = `digest-${new Date().toISOString().slice(0, 10)}.mp3`;
    const deliveries: RunSummary["deliveries"] = [];
    for (const chatId of recipients) {
        try {
            if (speech) {
                await sendAudioFile(chatId, speech.mp3, { filename, title: "Головне за добу", performer: "Asist", durationSec: speech.durationSec, caption });
            }
            for (const text of messages) await sendText(chatId, text);
            deliveries.push({ chatId, ok: true });
        } catch (error) {
            // One unreachable person (e.g. never pressed /start) must not block the others.
            deliveries.push({ chatId, ok: false, error: error instanceof Error ? error.message : String(error) });
        }
    }
    if (deliveries.every((d) => !d.ok)) {
        throw new Error(`Не вдалося надіслати нікому: ${deliveries.map((d) => `${d.chatId}: ${d.error}`).join("; ")}`);
    }

    return {
        channelsOk: scraped.length - failed.length,
        channelsFailed: failed,
        postCount: posts.length,
        newsCount: digest.news.length,
        audio,
        deliveries,
    };
}

/** Best-effort failure notice to the owner (first recipient); never throws. */
export async function notifyFailure(error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    try {
        await sendText(resolveRecipients()[0], `⚠️ Дайджест не створено: ${message.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").slice(0, 1500)}`);
    } catch (notifyError) {
        console.error("[asist] could not notify owner:", notifyError instanceof Error ? notifyError.message : notifyError);
    }
}
