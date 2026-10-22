import { resolveChannels } from "./channels.js";
import { buildDigest, type DigestInputPost } from "./digest.js";
import { formatAudioCaption, formatLinksMessages, formatQuotaAlert } from "./format.js";
import { QuotaExhaustedError } from "./quota.js";
import { resolveRecipients } from "./recipients.js";
import { scrapeChannels } from "./scrape.js";
import { sendAudioFile, sendText } from "./telegram.js";
import { speak, type SpeechResult } from "./tts.js";
import { digestDayKey, saveDigest } from "./store.js";

export const DEFAULT_WINDOW_HOURS = 24;
export const MAX_WINDOW_HOURS = 72;

export interface RunSummary {
    channelsOk: number;
    channelsFailed: Array<{ channel: string; error: string }>;
    postCount: number;
    newsCount: number;
    audio: { ok: boolean; durationSec?: number; error?: string };
    deliveries: Array<{ chatId: string; ok: boolean; error?: string }>;
    /** Digest saved for the voice reply; false means voice replies are unavailable today (delivery still happened). */
    stored: boolean;
}

/**
 * Scrape channels -> Gemini digest of ALL posts -> Gemini TTS -> Telegram (audio, then text with links) to every recipient.
 * A TTS failure is not fatal: the text digest with links is still delivered. A Gemini quota hit (429) in either
 * Gemini step is reported to every recipient: TTS right here, the digest via the caller's notifyFailure.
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
    const stored = await saveDigest(digestDayKey(), digest).then(
        () => true,
        (error: unknown) => {
            console.error("[asist] saving digest failed:", error);
            return false;
        },
    );

    let speech: SpeechResult | null = null;
    let quotaAlert: QuotaExhaustedError | null = null;
    let audio: RunSummary["audio"] = { ok: false, error: "немає тексту для озвучення" };
    if (digest.script) {
        try {
            speech = await speak(digest.script);
            audio = { ok: true, durationSec: speech.durationSec };
        } catch (error) {
            audio = { ok: false, error: error instanceof Error ? error.message : String(error) };
            if (error instanceof QuotaExhaustedError) quotaAlert = error;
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
                await sendAudioFile(chatId, speech.mp3, { filename, title: "Новини за добу", performer: "Asist", durationSec: speech.durationSec, caption });
            }
            for (const text of messages) await sendText(chatId, text);
            if (stored && digest.news.length > 0) {
                await sendText(chatId, `🎙 Голосом назвіть номер новини (1–${digest.news.length}), і я пришлю текст для телесуфлера.`);
            }
            deliveries.push({ chatId, ok: true });
        } catch (error) {
            // One unreachable person (e.g. never pressed /start) must not block the others.
            deliveries.push({ chatId, ok: false, error: error instanceof Error ? error.message : String(error) });
        }
    }
    // After the digest itself, so the recipients get the news first and then learn why the audio is missing.
    if (quotaAlert) await notifyQuota(quotaAlert);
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
        stored,
    };
}

/** Sends the quota/billing notice to EVERY recipient (each send is best-effort; never throws). */
export async function notifyQuota(error: QuotaExhaustedError): Promise<void> {
    const message = formatQuotaAlert(error);
    let recipients: string[];
    try {
        recipients = resolveRecipients();
    } catch (configError) {
        console.error("[asist] cannot notify about quota:", configError instanceof Error ? configError.message : configError);
        return;
    }
    for (const chatId of recipients) {
        try {
            await sendText(chatId, message);
        } catch (sendError) {
            console.error(`[asist] quota notice to ${chatId} failed:`, sendError instanceof Error ? sendError.message : sendError);
        }
    }
}

/** Best-effort failure notice: quota exhaustion goes to every recipient, anything else to the owner (first recipient); never throws. */
export async function notifyFailure(error: unknown): Promise<void> {
    if (error instanceof QuotaExhaustedError) return notifyQuota(error);
    const message = error instanceof Error ? error.message : String(error);
    try {
        await sendText(resolveRecipients()[0], `⚠️ Дайджест не створено: ${message.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").slice(0, 1500)}`);
    } catch (notifyError) {
        console.error("[asist] could not notify owner:", notifyError instanceof Error ? notifyError.message : notifyError);
    }
}
