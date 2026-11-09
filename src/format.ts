import type { DigestNewsItem, DigestOffer, DigestResult, DigestSpotlight } from "./digest.js";
import { TELEPROMPTER_MAX } from "./voice.js";
import type { QuotaExhaustedError } from "./quota.js";

const TELEGRAM_TEXT_LIMIT = 4000;
const TELEGRAM_CAPTION_LIMIT = 1000;

function escapeHtml(value: string): string {
    return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttr(value: string): string {
    return escapeHtml(value).replace(/"/g, "&quot;");
}

/** Caption under the audio message: the spoken headline ("ГОЛОВНЕ на сьогодні <дата>"). */
export function formatAudioCaption(digest: DigestResult): string {
    return `<b>${escapeHtml(digest.headline)}</b>`.slice(0, TELEGRAM_CAPTION_LIMIT);
}

function formatItem(item: DigestNewsItem, number: number): string {
    const marker = { critical: "🔴", important: "🟡", regular: "⚪" }[item.importance];
    const lines = [`${marker} <b>${number}. ${escapeHtml(item.title)}</b>`, escapeHtml(item.summary)];
    if (item.action) lines.push(`<i>Що робити:</i> ${escapeHtml(item.action)}`);
    if (item.links.length > 0) {
        lines.push(item.links.map((l) => `<a href="${escapeAttr(l.url)}">${escapeHtml(l.label)}</a>`).join(" · "));
    }
    return lines.join("\n");
}

function formatSpotlight(marker: string, label: string, spot: DigestSpotlight): string {
    const lines = [`${marker} <b>${escapeHtml(label)}: ${escapeHtml(spot.title)}</b>`, escapeHtml(spot.summary)];
    lines.push(spot.links.map((l) => `<a href="${escapeAttr(l.url)}">${escapeHtml(l.label)}</a>`).join(" · "));
    return lines.join("\n");
}

function formatOffer(offer: DigestOffer): string {
    const lines = ["🏆 <b>Найкраща пропозиція дня</b>", escapeHtml(offer.text)];
    if (offer.links.length > 0) lines.push(offer.links.map((l) => `<a href="${escapeAttr(l.url)}">${escapeHtml(l.label)}</a>`).join(" · "));
    return lines.join("\n\n");
}

/** Splits an overlong block into Telegram-sized pieces; nothing is cut off. */
function chunkBlock(block: string): string[] {
    if (block.length <= TELEGRAM_TEXT_LIMIT) return [block];
    const chunks: string[] = [];
    for (let i = 0; i < block.length; i += TELEGRAM_TEXT_LIMIT) chunks.push(block.slice(i, i + TELEGRAM_TEXT_LIMIT));
    return chunks;
}

/** Text companion to the audio: useful item and best offer (verbatim post text) first, then every news item with links. Split into Telegram-sized messages. */
export function formatLinksMessages(digest: DigestResult): string[] {
    const blocks: string[] = [];
    if (digest.useful) blocks.push(...chunkBlock(formatSpotlight("🎯", "Корисне", digest.useful)));
    if (digest.bestOffer) blocks.push(...chunkBlock(formatOffer(digest.bestOffer)));
    digest.news.forEach((item, index) => blocks.push(...chunkBlock(formatItem(item, index + 1))));
    if (blocks.length === 0) return [`<b>Новин за добу немає.</b>\n${escapeHtml(digest.headline)}`];
    const messages: string[] = [];
    let current = "";
    for (const block of blocks) {
        if (current && current.length + block.length + 2 > TELEGRAM_TEXT_LIMIT) {
            messages.push(current);
            current = "";
        }
        current += (current ? "\n\n" : "") + block;
    }
    if (current) messages.push(current);
    return messages;
}

/**
 * Footer after the digest: which numbers are the important ones, and how to get the short text for a post.
 * Every mode gets it — the number reply is typed in both text and voice mode.
 */
export function formatNumberPrompt(digest: DigestResult, maxNumbers = 5): string {
    const numbered = digest.news.map((item, index) => ({ item, n: index + 1 }));
    const critical = numbered.filter((entry) => entry.item.importance === "critical").slice(0, maxNumbers);
    const picked = critical.length > 0 ? critical : numbered.filter((entry) => entry.item.importance === "important").slice(0, maxNumbers);
    const lines: string[] = [];
    if (picked.length > 0) lines.push(`🔴 Найважливіше: ${picked.map((entry) => entry.n).join(", ")}`);
    lines.push(`✍️ Напишіть номери новин (1–${digest.news.length}) — надішлю текст до ${TELEPROMPTER_MAX} символів для поста.`);
    return lines.join("\n");
}

const BILLING_LINKS = {
    openrouter: { title: "Ліміт OpenRouter вичерпано", url: "https://openrouter.ai/credits", label: "OpenRouter credits" },
    googlecloud: { title: "Ліміт Google Cloud Text-to-Speech", url: "https://cloud.google.com/text-to-speech/pricing", label: "Google Cloud TTS billing and quotas" },
} as const;

/** Notice for every recipient: the provider refused a request because of quota or billing configuration. */
export function formatQuotaAlert(error: QuotaExhaustedError): string {
    const billing = BILLING_LINKS[error.provider];
    const consequence = {
        digest: "Дайджест за добу не створено.",
        tts: "Текстовий дайджест надіслано, але без аудіо.",
        reply: "Відповідь на номер новини не створено.",
    }[error.service];
    const reason = error.daily
        ? "Ліміт або баланс вичерпано, повторні спроби не допоможуть."
        : "Провайдер відхиляє запити через ліміт (429), повторні спроби не допомогли.";
    const lines = [
        `⚠️ <b>${billing.title}</b>`,
        consequence,
        `${reason} Модель: <code>${escapeHtml(error.model)}</code>.`,
        `${error.provider === "googlecloud" ? "Перевірте квоту й платіжний акаунт" : "Щоб дайджест працював далі, потрібно поповнити баланс"}: <a href="${billing.url}">${billing.label}</a>.`,
    ];
    if (error.detail) lines.push(`<i>${escapeHtml(error.detail)}</i>`);
    return lines.join("\n").slice(0, TELEGRAM_TEXT_LIMIT);
}
