import * as cheerio from "cheerio";
import type { ChannelPost, ChannelScrapeResult } from "./scrape.js";

/**
 * News websites on WordPress, read through the public REST API (/wp-json/wp/v2/posts).
 * Each article becomes one post, so it flows through the same digest as the Telegram channels.
 */

/** Sites to digest. Edit this list to change sources. */
export const DEFAULT_SITES = ["https://www.avianews.com"] as const;

const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36";
const PER_PAGE = 20;
const MAX_PAGES = 50;
const PAGE_TIMEOUT_MS = 12_000;
const PAGE_RETRIES = 1;
/** WP filters `after`/`before` in the site's local time; this margin absorbs any offset, exact filtering uses date_gmt. */
const WINDOW_MARGIN_MS = 24 * 3_600_000;

interface WpPost {
    id: number;
    date_gmt: string;
    link: string;
    title: { rendered: string };
    content: { rendered: string };
}

function siteLabel(site: string): string {
    return new URL(site).hostname.replace(/^www\./, "");
}

function htmlToText(html: string): string {
    const $ = cheerio.load(html);
    $("script, style, figure").remove();
    $("br").replaceWith("\n");
    $("p, li, h1, h2, h3, h4, h5, h6, blockquote").append("\n\n");
    return $.root()
        .text()
        .replace(/\u00a0/g, " ")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

/** Converts one WP REST article into a digest post; external links from the body are kept (links to the site itself are not). */
export function parseWpPost(post: WpPost, site: string): ChannelPost {
    const label = siteLabel(site);
    const $ = cheerio.load(post.content.rendered);
    const links = new Set<string>();
    $("a[href]").each((_, a) => {
        const href = $(a).attr("href");
        if (!href || !/^https?:\/\//i.test(href)) return;
        if (new URL(href).hostname.replace(/^www\./, "") !== label) links.add(href);
    });
    const title = cheerio.load(post.title.rendered).text().trim();
    const body = htmlToText(post.content.rendered);
    return {
        id: `${label}/${post.id}`,
        channel: label,
        date: `${post.date_gmt}Z`,
        text: body ? `${title}\n\n${body}` : title,
        links: [...links],
        hasMedia: false,
        url: post.link,
    };
}

async function fetchPageOnce(url: string): Promise<{ posts: WpPost[]; totalPages: number }> {
    const res = await fetch(url, {
        headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
        redirect: "follow",
        signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const posts = (await res.json()) as WpPost[];
    if (!Array.isArray(posts)) throw new Error("несподівана відповідь WordPress API");
    return { posts, totalPages: Number(res.headers.get("x-wp-totalpages")) || 1 };
}

async function fetchPage(url: string): Promise<{ posts: WpPost[]; totalPages: number }> {
    for (let attempt = 0; ; attempt += 1) {
        try {
            return await fetchPageOnce(url);
        } catch (error) {
            if (attempt >= PAGE_RETRIES) throw error;
            const { promise, resolve } = Promise.withResolvers<void>();
            setTimeout(resolve, 1000);
            await promise;
        }
    }
}

/** Articles of one WordPress site published inside [sinceMs, untilMs]. Any failure or hitting the page cap is reported, so a scrape is never silently partial. */
export async function scrapeSite(site: string, sinceMs: number, untilMs = Number.POSITIVE_INFINITY): Promise<ChannelScrapeResult> {
    const label = siteLabel(site);
    const base = new URL("/wp-json/wp/v2/posts", site);
    base.searchParams.set("per_page", String(PER_PAGE));
    base.searchParams.set("orderby", "date");
    base.searchParams.set("order", "desc");
    base.searchParams.set("_fields", "id,date_gmt,link,title,content");
    base.searchParams.set("after", new Date(sinceMs - WINDOW_MARGIN_MS).toISOString().slice(0, 19));
    if (Number.isFinite(untilMs)) base.searchParams.set("before", new Date(untilMs + WINDOW_MARGIN_MS).toISOString().slice(0, 19));

    const collected: ChannelPost[] = [];
    try {
        for (let page = 1; ; page += 1) {
            if (page > MAX_PAGES) throw new Error(`пройдено ${MAX_PAGES} сторінок, а вікно ще не вичерпано — дайджест може бути неповним`);
            base.searchParams.set("page", String(page));
            const { posts, totalPages } = await fetchPage(base.toString());
            collected.push(...posts.map((post) => parseWpPost(post, site)));
            if (posts.length < PER_PAGE || page >= totalPages) break;
        }
    } catch (caught) {
        const error = caught instanceof Error ? caught.message : String(caught);
        return { channel: label, posts: filterWindow(collected, sinceMs, untilMs), error };
    }
    return { channel: label, posts: filterWindow(collected, sinceMs, untilMs) };
}

function filterWindow(posts: ChannelPost[], sinceMs: number, untilMs: number): ChannelPost[] {
    return posts.filter((p) => {
        const at = Date.parse(p.date);
        return at >= sinceMs && at <= untilMs;
    });
}

/** Scrapes every site for the window [sinceMs, untilMs]. */
export async function scrapeSitesBetween(sites: readonly string[], sinceMs: number, untilMs: number): Promise<ChannelScrapeResult[]> {
    return Promise.all(sites.map((site) => scrapeSite(site, sinceMs, untilMs)));
}
