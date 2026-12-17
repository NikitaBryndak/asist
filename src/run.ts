import { resolveChannels } from "./channels.js";
import { isAudioEnabled } from "./audio.js";
import { renderSlide } from "./carousel.js";
import { buildDigest, type DigestInputPost } from "./digest.js";
import { formatAudioCaption, formatLinksMessages, formatNumberPrompt, formatQuotaAlert } from "./format.js";
import { QuotaExhaustedError } from "./quota.js";
import { resolveRecipients } from "./recipients.js";
import { scrapeChannelsBetween } from "./scrape.js";
import { DEFAULT_SITES, scrapeSitesBetween } from "./sites.js";
import { getWebhookInfo, sendAudioFile, sendText } from "./telegram.js";
import { speak, type SpeechResult } from "./tts.js";
import { digestDayKey, saveDigest } from "./store.js";

export const DEFAULT_WINDOW_HOURS = 24;
export const MAX_WINDOW_HOURS = 72;

export interface RunSummary {
    channelsOk: number;
    channelsFailed: Array<{ channel: string; error: string }>;
    postCount: number;
    newsCount: number;
    /** Speech stage: `disabled` means DIGEST_AUDIO is off, so no speech was requested at all. */
    audio: { ok: boolean; disabled?: boolean; durationSec?: number; error?: string };
    deliveries: Array<{ chatId: string; ok: boolean; error?: string }>;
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
 * Scrape channels -> OpenRouter digest -> Telegram: everyone gets the text digest with links; with
 * DIGEST_AUDIO enabled it is also spoken by Google Cloud Ukrainian WaveNet.
 * `options` rebuilds a past day: pass the day's window, labels and blob key (see kyivDayWindow).
 * A TTS failure is not fatal: the text digest with links is still delivered. A Cloud TTS quota hit
 * is reported to every recipient; digest quota failures are reported by the caller's notifyFailure.
 */
export async function runDigest(hours: number = DEFAULT_WINDOW_HOURS, options: DigestOptions = {}): Promise<RunSummary> {
    const recipients = resolveRecipients(); // fail fast before scraping or generating the digest
    const untilMs = options.untilMs ?? Date.now();
    const scrapeStarted = Date.now();
    const sinceMs = untilMs - hours * 3_600_000;
    const scraped = (await Promise.all([scrapeChannelsBetween(resolveChannels(), sinceMs, untilMs), scrapeSitesBetween(DEFAULT_SITES, sinceMs, untilMs)])).flat();
    const scrapeMs = Date.now() - scrapeStarted;
    const failed = scraped.filter((r) => r.error).map((r) => ({ channel: r.channel, error: r.error as string }));
    // Any unread channel means the digest would be partial — fail loudly instead of omitting its posts.
    if (failed.length > 0) {
        throw new Error(`Не вдалося повністю прочитати канали: ${failed.map((f) => `${f.channel}: ${f.error}`).join("; ")}`);
    }

    const posts: DigestInputPost[] = scraped.flatMap((r) => r.posts.map((p) => ({ ...p, label: r.channel })));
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

    const audioEnabled = isAudioEnabled();
    let speech: SpeechResult | null = null;
    let quotaAlert: QuotaExhaustedError | null = null;
    let audio: RunSummary["audio"] = audioEnabled ? { ok: false, error: "немає тексту для озвучення" } : { ok: false, disabled: true };
    if (audioEnabled && digest.script) {
        try {
            speech = await speak(digest.script);
            audio = { ok: true, durationSec: speech.durationSec };
        } catch (error) {
            audio = { ok: false, error: error instanceof Error ? error.message : String(error) };
            if (error instanceof QuotaExhaustedError) quotaAlert = error;
            console.error("[asist] TTS failed, sending text only:", audio.error);
        }
    }

    // Everyone gets one message with ⬅️ / ✅ / ➡️ buttons when they can work: the digest is stored (presses read
    // it) and the webhook receives button presses (POST /api/setup). Otherwise the full text list is sent.
    const carousel = stored && (await buttonsReachWebhook()) ? renderSlide(digest, dayKey, 0) : null;
    const messages = carousel ? [] : formatLinksMessages(digest);
    const caption = formatAudioCaption(digest);
    const filename = `digest-${dayKey}.mp3`;
    const deliveries: RunSummary["deliveries"] = [];
    for (const chatId of recipients) {
        try {
            if (speech) {
                await sendAudioFile(chatId, speech.mp3, { filename, title: "Новини за добу", performer: "Asist", durationSec: speech.durationSec, caption });
            }
            if (carousel) await sendText(chatId, carousel.text, carousel.keyboard);
            for (const text of messages) await sendText(chatId, text);
            if (stored && digest.news.length > 0) {
                await sendText(chatId, formatNumberPrompt(digest));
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
        timings: { scrapeMs, digestMs },
    };
}

/** True when Telegram forwards button presses (callback_query) to the webhook; any doubt means false. */
export async function buttonsReachWebhook(): Promise<boolean> {
    try {
        const info = await getWebhookInfo();
        return Boolean(info.url) && (info.allowed_updates ?? []).includes("callback_query");
    } catch (error) {
        console.error("[asist] webhook check failed, sending the text list:", error instanceof Error ? error.message : error);
        return false;
    }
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
