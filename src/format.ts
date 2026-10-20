import type { DigestNewsItem, DigestResult } from "./digest.js";
import type { QuotaExhaustedError } from "./quota.js";

const TELEGRAM_TEXT_LIMIT = 4000;
const TELEGRAM_CAPTION_LIMIT = 1000;

function escapeHtml(value: string): string {
    return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttr(value: string): string {
    return escapeHtml(value).replace(/"/g, "&quot;");
}

/** Caption under the audio message: headline + date. */
export function formatAudioCaption(digest: DigestResult, now: Date = new Date()): string {
    const date = now.toLocaleDateString("uk-UA", { day: "numeric", month: "long", timeZone: "Europe/Kyiv" });
    return `<b>Новини за добу, ${escapeHtml(date)}</b>\n${escapeHtml(digest.headline)}`.slice(0, TELEGRAM_CAPTION_LIMIT);
}

function formatItem(item: DigestNewsItem): string {
    const marker = { critical: "🔴", important: "🟡", regular: "⚪" }[item.importance];
    const lines = [`${marker} <b>${escapeHtml(item.title)}</b>`, escapeHtml(item.summary)];
    if (item.action) lines.push(`<i>Що робити:</i> ${escapeHtml(item.action)}`);
    if (item.links.length > 0) {
        lines.push(item.links.map((l) => `<a href="${escapeAttr(l.url)}">${escapeHtml(l.label)}</a>`).join(" · "));
    }
    return lines.join("\n");
}

/** Text companion to the audio: every news item with links to the mentioned posts/pages. Split into Telegram-sized messages. */
export function formatLinksMessages(digest: DigestResult): string[] {
    if (digest.news.length === 0) return [`<b>Новин за добу немає.</b>\n${escapeHtml(digest.headline)}`];
    const messages: string[] = [];
    let current = "";
    for (const item of digest.news) {
        const block = formatItem(item).slice(0, TELEGRAM_TEXT_LIMIT);
        if (current && current.length + block.length + 2 > TELEGRAM_TEXT_LIMIT) {
            messages.push(current);
            current = "";
        }
        current += (current ? "\n\n" : "") + block;
    }
    if (current) messages.push(current);
    return messages;
}

const BILLING_URL = "https://ai.google.dev/gemini-api/docs/billing";

/** Notice for every recipient: Gemini refused with a quota/429 error, so the free allowance is used up and billing is needed. */
export function formatQuotaAlert(error: QuotaExhaustedError): string {
    const consequence = error.service === "digest" ? "Дайджест за добу не створено." : "Текстовий дайджест надіслано, але без аудіо.";
    const reason = error.daily
        ? "Денний ліміт вичерпано, або для цієї моделі безкоштовної квоти немає."
        : "Google відхиляє запити через ліміт (429), повторні спроби не допомогли.";
    const lines = [
        "⚠️ <b>Ліміт Google Gemini вичерпано</b>",
        consequence,
        `${reason} Модель: <code>${escapeHtml(error.model)}</code>.`,
        `Щоб дайджест працював далі, потрібно підключити оплату: <a href="${BILLING_URL}">Gemini API billing</a>.`,
    ];
    if (error.detail) lines.push(`<i>${escapeHtml(error.detail)}</i>`);
    return lines.join("\n").slice(0, TELEGRAM_TEXT_LIMIT);
}
