import type { DigestResult, NewsImportance, NewsLink } from "./digest.js";
import type { InlineKeyboard } from "./telegram.js";

/**
 * Digest as one Telegram message with ⬅️ / ✅ / ➡️ buttons: each press edits the message to the previous or
 * next slide, ✅ saves the current one. Slide order: useful item, best offer, then every news item (numbered
 * 1..N like the typed-number replies). Button data is "<op>:<Kyiv day>:<slide index>", so a press is answered
 * from the stored digest of that day and old messages keep working after newer digests arrive.
 */

export type SlideKind = "useful" | "offer" | "news";

export interface Slide {
    /** Stable id inside one digest: "useful", "offer" or "news:<n>". */
    key: string;
    kind: SlideKind;
    /** News number (1-based) for news slides. */
    number?: number;
    importance?: NewsImportance;
    title: string;
    /** The digest's summary; for the best offer this is the verbatim post text. */
    summary: string;
    action: string;
    links: NewsLink[];
    /** Post ids ("<channel>/<number>") the slide is based on, for fetching the original text. */
    sourceIds: string[];
}

const TELEGRAM_TEXT_LIMIT = 4000;
const MARKER: Record<NewsImportance, string> = { critical: "🔴", important: "🟡", regular: "⚪" };

/** Post ids for slides of digests stored before sourceIds were kept: derived from t.me post links. */
function idsFromLinks(links: NewsLink[]): string[] {
    const ids: string[] = [];
    for (const { url } of links) {
        const match = /^https?:\/\/t\.me\/(?:s\/)?([A-Za-z][A-Za-z0-9_]{4,31})\/(\d+)/i.exec(url);
        if (match && !ids.includes(`${match[1]}/${match[2]}`)) ids.push(`${match[1]}/${match[2]}`);
    }
    return ids;
}

export function digestSlides(digest: DigestResult): Slide[] {
    const slides: Slide[] = [];
    if (digest.useful) {
        const u = digest.useful;
        slides.push({ key: "useful", kind: "useful", title: u.title, summary: u.summary, action: "", links: u.links, sourceIds: u.sourceIds ?? idsFromLinks(u.links) });
    }
    if (digest.bestOffer) {
        const o = digest.bestOffer;
        slides.push({
            key: "offer",
            kind: "offer",
            title: "Найкраща пропозиція дня",
            summary: o.text,
            action: "",
            links: o.links,
            sourceIds: o.sourceIds ?? idsFromLinks(o.links).slice(0, 1),
        });
    }
    digest.news.forEach((item, index) => {
        slides.push({
            key: `news:${index + 1}`,
            kind: "news",
            number: index + 1,
            importance: item.importance,
            title: item.title,
            summary: item.summary,
            action: item.action,
            links: item.links,
            sourceIds: item.sourceIds ?? idsFromLinks(item.links),
        });
    });
    return slides;
}

function escapeHtml(value: string): string {
    return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttr(value: string): string {
    return escapeHtml(value).replace(/"/g, "&quot;");
}

/** Escaped text cut to fit `budget` characters (after escaping), with an ellipsis when shortened. */
function fitEscaped(text: string, budget: number): string {
    let escaped = escapeHtml(text);
    if (escaped.length <= budget) return escaped;
    let raw = text;
    while (escaped.length > budget && raw.length > 0) {
        raw = raw.slice(0, Math.floor(raw.length * 0.9));
        escaped = `${escapeHtml(raw.trimEnd())}…`;
    }
    return escaped;
}

function heading(slide: Slide): string {
    if (slide.kind === "useful") return `🎯 <b>Корисне: ${escapeHtml(slide.title)}</b>`;
    if (slide.kind === "offer") return `🏆 <b>${escapeHtml(slide.title)}</b>`;
    return `${MARKER[slide.importance ?? "regular"]} <b>${slide.number}. ${escapeHtml(slide.title)}</b>`;
}

/** Text of one slide: headline, the item, links, position. Always under the Telegram limit; links are never cut. */
export function formatSlide(digest: DigestResult, slides: Slide[], index: number): string {
    const slide = slides[index];
    const top = `<i>${escapeHtml(digest.headline)}</i>`;
    const head = heading(slide);
    const tail: string[] = [];
    if (slide.action) tail.push(`<i>Що робити:</i> ${escapeHtml(slide.action)}`);
    if (slide.links.length > 0) tail.push(slide.links.map((l) => `<a href="${escapeAttr(l.url)}">${escapeHtml(l.label)}</a>`).join(" · "));
    tail.push(`<i>${index + 1} / ${slides.length}</i>`);
    const fixed = [top, head, ...tail].join("\n\n").length + 4;
    const body = fitEscaped(slide.summary, Math.max(200, TELEGRAM_TEXT_LIMIT - fixed));
    return [top, head, body, ...tail].join("\n\n");
}

export type CarouselOp = "nav" | "yes";

export interface CarouselPress {
    op: CarouselOp;
    day: string;
    index: number;
}

export function callbackData(op: CarouselOp, day: string, index: number): string {
    return `${op === "nav" ? "n" : "y"}:${day}:${index}`;
}

export function parseCallbackData(data: string | undefined): CarouselPress | null {
    const match = /^([ny]):(\d{4}-\d{2}-\d{2}):(\d{1,4})$/.exec(data ?? "");
    if (!match) return null;
    return { op: match[1] === "n" ? "nav" : "yes", day: match[2], index: Number(match[3]) };
}

/** Back and Next wrap around, so the last slide leads to the first. */
export function slideKeyboard(day: string, index: number, total: number): InlineKeyboard {
    const prev = (index - 1 + total) % total;
    const next = (index + 1) % total;
    return [
        [
            { text: "⬅️ Назад", callback_data: callbackData("nav", day, prev) },
            { text: "✅ Так", callback_data: callbackData("yes", day, index) },
            { text: "Далі ➡️", callback_data: callbackData("nav", day, next) },
        ],
    ];
}

/** Text and buttons for slide `index` (clamped into range) of a stored digest; null when the digest has nothing to show. */
export function renderSlide(digest: DigestResult, day: string, index: number): { text: string; keyboard: InlineKeyboard; slide: Slide; index: number } | null {
    const slides = digestSlides(digest);
    if (slides.length === 0) return null;
    const at = Math.min(Math.max(0, index), slides.length - 1);
    return { text: formatSlide(digest, slides, at), keyboard: slideKeyboard(day, at, slides.length), slide: slides[at], index: at };
}
