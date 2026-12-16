import { parseChannelPage } from "./scrape.js";
import { DEFAULT_SITES, parseWpPost } from "./sites.js";

/**
 * Original text of the posts behind a saved (✅) digest item, fetched from their links when the button is
 * pressed: a Telegram post through its embed page (t.me/<channel>/<n>?embed=1), a WordPress article through
 * /wp-json/wp/v2/posts/<id>. Source ids are the digest's "<channel>/<number>" / "<site>/<post id>".
 */

const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36";
const FETCH_TIMEOUT_MS = 12_000;
const MEDIA_ONLY = "[допис без тексту — лише фото чи відео]";

export interface OriginalPost {
    id: string;
    url: string;
    text: string;
}

export interface OriginalResult {
    /** All fetched posts joined; empty when none could be read. */
    text: string;
    posts: OriginalPost[];
    /** One line per post that could not be read. */
    errors: string[];
}

function siteFor(label: string): string | undefined {
    return DEFAULT_SITES.find((site) => new URL(site).hostname.replace(/^www\./, "") === label);
}

async function fetchOk(url: string, accept: string): Promise<Response> {
    const res = await fetch(url, {
        headers: { "User-Agent": USER_AGENT, Accept: accept, "Accept-Language": "uk,en;q=0.8" },
        redirect: "follow",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res;
}

/** Fetches one source post by its digest id. */
export async function fetchOriginalPost(sourceId: string): Promise<OriginalPost> {
    const slash = sourceId.lastIndexOf("/");
    const source = sourceId.slice(0, slash);
    const number = sourceId.slice(slash + 1);
    if (slash <= 0 || !/^\d+$/.test(number)) throw new Error(`невідомий ідентифікатор поста "${sourceId}"`);

    const site = siteFor(source);
    if (site) {
        const api = new URL(`/wp-json/wp/v2/posts/${number}`, site);
        api.searchParams.set("_fields", "id,date_gmt,link,title,content");
        const post = parseWpPost(await (await fetchOk(api.toString(), "application/json")).json(), site);
        return { id: sourceId, url: post.url ?? api.toString(), text: post.text };
    }

    const url = `https://t.me/${source}/${number}`;
    const html = await (await fetchOk(`${url}?embed=1&mode=tme`, "text/html")).text();
    const post = parseChannelPage(html, source).posts.find((p) => p.id.toLowerCase() === sourceId.toLowerCase());
    if (!post) throw new Error("пост не знайдено (видалено або канал закрив перегляд)");
    return { id: sourceId, url, text: post.text || MEDIA_ONLY };
}

/** Every source post of an item; one failing post does not lose the others. */
export async function fetchOriginalText(sourceIds: string[]): Promise<OriginalResult> {
    const results = await Promise.allSettled(sourceIds.map((id) => fetchOriginalPost(id)));
    const posts: OriginalPost[] = [];
    const errors: string[] = [];
    results.forEach((result, i) => {
        if (result.status === "fulfilled") posts.push(result.value);
        else errors.push(`${sourceIds[i]}: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`);
    });
    const text = posts.length === 1 ? posts[0].text : posts.map((p) => `[${p.url}]\n${p.text}`).join("\n\n---\n\n");
    return { text, posts, errors };
}
