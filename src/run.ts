import { resolveChannels } from "./channels.js";
import { buildDigest, type DigestInputPost } from "./digest.js";
import { formatAudioCaption, formatLinksMessages, formatQuotaAlert } from "./format.js";
import { QuotaExhaustedError } from "./quota.js";
import { resolveRecipients } from "./recipients.js";
import { scrapeChannelsBetween } from "./scrape.js";
import { sendAudioFile, sendText } from "./telegram.js";
import { speak, type SpeechResult } from "./tts.js";
import { digestDayKey, saveDigest } from "./store.js";
import { DEFAULT_MODE, getModes, type DigestMode } from "./prefs.js";

export const DEFAULT_WINDOW_HOURS = 24;
export const MAX_WINDOW_HOURS = 72;

export interface RunSummary {
    channelsOk: number;
    channelsFailed: Array<{ channel: string; error: string }>;
    postCount: number;
    newsCount: number;
    audio: { ok: boolean; durationSec?: number; error?: string; skipped?: string };
    deliveries: Array<{ chatId: string; mode: DigestMode; ok: boolean; error?: string }>;
    /** Digest saved for the voice reply; false means voice replies are unavailable today (delivery still happened). */
    stored: boolean;
    /** Wall-clock split of the run, for diagnosing slow days. */
    timings: { scrapeMs: number; digestMs: number };
}

export interface DigestOptions {
    /** End of the window (UTC ms); the window is the `hours` before it. Defaults to now. */
    untilMs?: number;
    /** Headline date label, e.g. "23 жовтня". Defaults to today in Kyiv. */
    dateLabel?: string;
    /** Window label for the prompt, e.g. "за 23 жовтня". Defaults to the model's own phrasing. */
    windowLabel?: string;
    /** Blob day key to store the digest under; defaults to today in Kyiv. */
    dayKey?: string;
}

/**
 * Scrape channels -> Gemini digest of ALL posts -> Gemini TTS (only when someone is in voice mode) -> Telegram:
 * audio to the recipients in voice mode, the text with links to everyone.
 * `options` rebuilds a past day: pass the day's window, labels and blob key (see kyivDayWindow).
 * A TTS failure is not fatal: the text digest with links is still delivered. A Gemini quota hit (429) in either
 * Gemini step is reported to every recipient: TTS right here, the digest via the caller's notifyFailure.
 */
export async function runDigest(hours: number = DEFAULT_WINDOW_HOURS, options: DigestOptions = {}): Promise<RunSummary> {
    const recipients = resolveRecipients(); // fail fast, before spending scrape/Gemini time
    const modes = await getModes(recipients);
    const wantsVoice = recipients.filter((chatId) => modes.get(chatId) === "voice");
    const untilMs = options.untilMs ?? Date.now();
    const scrapeStarted = Date.now();
    const scraped = await scrapeChannelsBetween(resolveChannels(), untilMs - hours * 3_600_000, untilMs);
    const scrapeMs = Date.now() - scrapeStarted;
    const failed = scraped.filter((r) => r.error).map((r) => ({ channel: r.channel, error: r.error as string }));
    if (failed.length === scraped.length) {
        throw new Error(`Жоден канал не вдалося прочитати: ${failed.map((f) => `${f.channel}: ${f.error}`).join("; ")}`);
    }

    const posts: DigestInputPost[] = scraped
        .flatMap((r) => r.posts.map((p) => ({ ...p, label: r.channel })))
        .filter((p) => p.text.trim() || p.links.length > 0);
    if (posts.length === 0) {
        throw new Error(options.dateLabel ? `За ${options.dateLabel} у каналах немає постів` : `За останні ${hours} год у каналах немає постів`);
    }

    const digestStarted = Date.now();
    const digest = await buildDigest(posts, hours, options.windowLabel, options.dateLabel);
    const digestMs = Date.now() - digestStarted;
    const dayKey = options.dayKey ?? digestDayKey();
    const stored = await saveDigest(dayKey, digest).then(
        () => true,
        (error: unknown) => {
            console.error("[asist] saving digest failed:", error);
            return false;
        },
    );

    let speech: SpeechResult | null = null;
    let quotaAlert: QuotaExhaustedError | null = null;
    let audio: RunSummary["audio"] = { ok: false, error: "немає тексту для озвучення" };
    if (digest.script && wantsVoice.length === 0) {
        // Text-only day: nobody wants audio, so TTS is never requested (no Gemini TTS tokens spent).
        audio = { ok: false, skipped: "усі отримувачі в текстовому режимі" };
    } else if (digest.script) {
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
    const filename = `digest-${dayKey}.mp3`;
    const deliveries: RunSummary["deliveries"] = [];
    for (const chatId of recipients) {
        const mode = modes.get(chatId) ?? DEFAULT_MODE;
        try {
            if (speech && mode === "voice") {
                await sendAudioFile(chatId, speech.mp3, { filename, title: "Новини за добу", performer: "Asist", durationSec: speech.durationSec, caption });
            }
            for (const text of messages) await sendText(chatId, text);
            if (stored && mode === "voice" && digest.news.length > 0) {
                await sendText(chatId, `🎙 Голосом назвіть номер новини (1–${digest.news.length}), і я пришлю текст для телесуфлера.`);
            }
            deliveries.push({ chatId, mode, ok: true });
        } catch (error) {
            // One unreachable person (e.g. never pressed /start) must not block the others.
            deliveries.push({ chatId, mode, ok: false, error: error instanceof Error ? error.message : String(error) });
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
        timings: { scrapeMs, digestMs },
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
