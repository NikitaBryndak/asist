import type { DigestNewsItem, DigestOffer, DigestResult, DigestSpotlight } from "./digest.js";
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

/** Text companion to the audio: useful item and best offer (verbatim post text) first, then every news item with links. Split into Telegram-sized messages. */
export function formatLinksMessages(digest: DigestResult): string[] {
    const blocks: string[] = [];
    if (digest.useful) blocks.push(formatSpotlight("🎯", "Корисне", digest.useful).slice(0, TELEGRAM_TEXT_LIMIT));
    if (digest.bestOffer) blocks.push(formatOffer(digest.bestOffer).slice(0, TELEGRAM_TEXT_LIMIT));
    digest.news.forEach((item, index) => blocks.push(formatItem(item, index + 1).slice(0, TELEGRAM_TEXT_LIMIT)));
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

const BILLING_LINKS = {
    gemini: { title: "Ліміт Google Gemini вичерпано", url: "https://ai.google.dev/gemini-api/docs/billing", label: "Gemini API billing" },
    openrouter: { title: "Ліміт OpenRouter вичерпано", url: "https://openrouter.ai/credits", label: "OpenRouter credits" },
} as const;

/** Notice for every recipient: the provider refused for a quota/billing reason, so money has to be added. */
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
        `Щоб дайджест працював далі, потрібно поповнити баланс: <a href="${billing.url}">${billing.label}</a>.`,
    ];
    if (error.detail) lines.push(`<i>${escapeHtml(error.detail)}</i>`);
    return lines.join("\n").slice(0, TELEGRAM_TEXT_LIMIT);
}
