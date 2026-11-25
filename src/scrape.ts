import * as cheerio from "cheerio";

/**
 * Public Telegram channel scraper (t.me/s/<channel> web preview).
 * Works for public channels with web preview only — private chats are not reachable this way.
 */

export interface ChannelPost {
    /** "<channel>/<number>" */
    id: string;
    channel: string;
    date: string;
    text: string;
    /** External links found in the post text (http/https). */
    links: string[];
    hasMedia: boolean;
    /** Direct link to the post when it is not a t.me post (website articles). */
    url?: string;
}

export interface ChannelScrapeResult {
    channel: string;
    posts: ChannelPost[];
    error?: string;
}

const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36";
const MAX_PAGES = 50;
const PAGE_TIMEOUT_MS = 12_000;
const PAGE_PAUSE_MS = 300;
const PAGE_RETRIES = 1;

/** Telegram usernames: 5-32 chars, letters/digits/underscore, start with a letter. */
export const CHANNEL_USERNAME_RE = /^[A-Za-z][A-Za-z0-9_]{4,31}$/;

/** Accepts "@name", "name", "t.me/name", "https://t.me/s/name/123" and returns the bare username, or null. */
export function normalizeChannelUsername(raw: string): string | null {
    const cleaned = raw
        .trim()
        .replace(/^https?:\/\//i, "")
        .replace(/^t\.me\/(s\/)?/i, "")
        .replace(/^@/, "")
        .split(/[/?#]/)[0];
    return CHANNEL_USERNAME_RE.test(cleaned) ? cleaned : null;
}

function nodeTextWithBreaks($: cheerio.CheerioAPI, el: Parameters<cheerio.CheerioAPI>[0]): string {
    const clone = $(el).clone();
    clone.find("br").replaceWith("\n");
    return clone
        .text()
        .replace(/\u00a0/g, " ")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

/** Parses one t.me/s page into posts plus the lowest post number seen (for ?before= paging). */
export function parseChannelPage(html: string, channel: string): { posts: ChannelPost[]; minId: number | null } {
    const $ = cheerio.load(html);
    const posts: ChannelPost[] = [];
    $(".tgme_widget_message").each((_, el) => {
        const id = $(el).attr("data-post");
        const date = $(el).find("time[datetime]").last().attr("datetime");
        if (!id || !date) return;
        const textEl = $(el).find(".tgme_widget_message_text").first();
        const links = new Set<string>();
        textEl.find("a[href]").each((__, a) => {
            const href = $(a).attr("href");
            if (href && /^https?:\/\//i.test(href)) links.add(href);
        });
        posts.push({
            id,
            channel,
            date,
            text: textEl.length ? nodeTextWithBreaks($, textEl) : "",
            links: [...links],
            hasMedia:
                $(el).find(".tgme_widget_message_photo_wrap, .tgme_widget_message_video_wrap, .tgme_widget_message_roundvideo_wrap, .tgme_widget_message_document_wrap").length > 0,
        });
    });
    const numbers = posts.map((p) => Number(p.id.split("/")[1])).filter((n) => Number.isFinite(n) && n > 0);
    return { posts, minId: numbers.length ? Math.min(...numbers) : null };
}

async function fetchChannelPageOnce(channel: string, before?: number): Promise<string> {
    const url = `https://t.me/s/${encodeURIComponent(channel)}${before ? `?before=${before}` : ""}`;
    const res = await fetch(url, {
        headers: { "User-Agent": USER_AGENT, "Accept-Language": "uk,en;q=0.8" },
        redirect: "follow",
        signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.text();
}

/** One page fetch with a single retry after a short pause; a flaky page must not lose posts. */
async function fetchChannelPage(channel: string, before?: number): Promise<string> {
    for (let attempt = 0; ; attempt += 1) {
        try {
            return await fetchChannelPageOnce(channel, before);
        } catch (error) {
            if (attempt >= PAGE_RETRIES) throw error;
            await pause(1000);
        }
    }
}

function pause(ms: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, ms);
    return promise;
}

/** Posts of one public channel inside [sinceMs, untilMs] (pages newest-first). Collected posts survive a mid-paging error, but the error is always reported; hitting the page cap while the window is unexhausted is also reported, so a scrape is never silently partial. */
export async function scrapeChannel(
    channel: string,
    sinceMs: number,
    maxPages = MAX_PAGES,
    untilMs = Number.POSITIVE_INFINITY,
): Promise<ChannelScrapeResult> {
    const collected: ChannelPost[] = [];
    let error: string | undefined;
    let complete = false;
    try {
        let before: number | undefined;
        for (let page = 0; page < maxPages; page += 1) {
            const { posts, minId } = parseChannelPage(await fetchChannelPage(channel, before), channel);
            if (posts.length === 0) {
                if (page === 0) throw new Error("немає публічного перегляду (закритий канал або вимкнено web-preview)");
                complete = true;
                break;
            }
            collected.push(...posts);
            const oldest = Math.min(...posts.map((p) => Date.parse(p.date)));
            if (oldest < sinceMs || !minId || minId <= 1) {
                complete = true;
                break;
            }
            before = minId;
            await pause(PAGE_PAUSE_MS);
        }
    } catch (caught) {
        error = caught instanceof Error ? caught.message : String(caught);
    }
    const posts = collected.filter((p) => {
        const at = Date.parse(p.date);
        return at >= sinceMs && at <= untilMs;
    });
    if (error) return { channel, posts, error };
    if (!complete) return { channel, posts, error: `пройдено ${maxPages} сторінок, а вікно ще не вичерпано — дайджест може бути неповним` };
    return { channel, posts };
}

/** Scrapes channels with bounded parallelism so ~40 channels finish well inside the function timeout. */
export async function scrapeChannels(channels: string[], hours: number, concurrency = 6): Promise<ChannelScrapeResult[]> {
    return scrapeChannelsBetween(channels, Date.now() - hours * 3_600_000, Number.POSITIVE_INFINITY, concurrency);
}

/** Scrapes channels for an explicit window [sinceMs, untilMs], used to rebuild a past day. */
export async function scrapeChannelsBetween(
    channels: string[],
    sinceMs: number,
    untilMs: number,
    concurrency = 6,
): Promise<ChannelScrapeResult[]> {
    const results: ChannelScrapeResult[] = new Array(channels.length);
    let next = 0;
    async function worker() {
        while (next < channels.length) {
            const index = next;
            next += 1;
            results[index] = await scrapeChannel(channels[index], sinceMs, MAX_PAGES, untilMs);
        }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, channels.length) }, worker));
    return results;
}
