import { chatJson } from "./openrouter.js";
import type { ChannelPost } from "./scrape.js";

/**
 * Headline-news digest over scraped channel posts, generated through OpenRouter.
 * Sources are referenced by short ids (m1, m2, …) and resolved to real URLs server-side,
 * so the model never has to write (or invent) a link.
 */

export type NewsImportance = "critical" | "important" | "regular";

export interface NewsLink {
    label: string;
    url: string;
}

export interface DigestNewsItem {
    importance: NewsImportance;
    title: string;
    summary: string;
    action: string;
    operators: string[];
    links: NewsLink[];
    /** Post ids ("<channel>/<number>") this item cites; set by parseDigest/buildDigest, optional for hand-built items. */
    sourceIds?: string[];
}

export interface DigestSpotlight {
    title: string;
    summary: string;
    links: NewsLink[];
    /** Post ids this spotlight cites; absent in digests stored before the button carousel. */
    sourceIds?: string[];
}

export interface DigestOffer {
    /** Verbatim text of the chosen channel post, unchanged. */
    text: string;
    links: NewsLink[];
    /** Post id of the chosen post; absent in digests stored before the button carousel. */
    sourceIds?: string[];
}

export interface DigestResult {
    /** Spoken and printed title: "ГОЛОВНЕ на сьогодні <дата>". */
    headline: string;
    news: DigestNewsItem[];
    useful: DigestSpotlight | null;
    bestOffer: DigestOffer | null;
    /** Plain-text speech script; URL removal happens at the TTS boundary, not in the text digest. */
    script: string;
}

export interface DigestInputPost extends ChannelPost {
    /** Human label of the channel/operator. */
    label: string;
}

const MAX_POST_CHARS = 5000;
/** Input budget per OpenRouter call: a busy day becomes several calls, never a dropped post. Output per batch stays far below the 16384-token cap. */
const BATCH_INPUT_MAX = 40_000;
const SELECT_SNIPPET_MAX = 200;
/** Uncovered-post repair rounds before the verbatim fallback kicks in. */
const MAX_REPAIR_ROUNDS = 3;
const SPOTLIGHT_TITLE_MAX = 90;
const SPOTLIGHT_SUMMARY_MAX = 140;
const CLOSING_MAX = 120;
/** External links kept per news item besides the source posts. */
const MAX_LINKS_PER_ITEM = 5;
const IMPORTANCE_RANK: Record<NewsImportance, number> = { critical: 0, important: 1, regular: 2 };

const NEWS_SYSTEM_PROMPT = `Ти особистий секретар директора турагентства в Україні. Директор стежить за десятками туроператорів у Telegram і не встигає читати. Щодня вона слухає повний голосовий дайджест і читає його текстом. Поверни JSON лише з полем "news": вижимка УСІХ повідомлень із цього запиту, строго по одному пункту на кожне повідомлення, без винятків. Нічого не пропускай і не відфільтровуй за важливістю: привітання, подяки, повідомлення без тексту (лише фото чи відео) — теж окремі пункти. Одна й та сама тема від кількох операторів — окремі пункти, кожен зі своїм джерелом. Не об'єднуй повідомлення. Охопи кожне повідомлення, яке містить інформацію: безпека і логістика, зміни правил, умови співпраці, ситуація в напрямках, ринкові тренди, а також акції, знижки, гарячі тури, ціни, готелі, нові формати турів, вебінари, анонси. Повідомлення без тексту (лише медіа): пункт із зазначкою, що це допис із медіа без тексту.
Правила:
— Лише факти з повідомлень. Нічого не вигадуй. Ціну не вигадуй і не переводь в іншу валюту.
— Для кожної новини "importance": "critical" для безпеки і логістики (тривоги, затримки на кордоні, закриті чи скасовані рейси, зміни в аеропортах), змін правил (візи, документи, страхування, митниця, податки, штрафи за анулювання), фінансових ризиків і закриття чи змін роботи оператора; "important" для змін у співпраці з операторами (комісії, умови оплати, лояльність, нові інструменти), ситуації в напрямках (погода, нестабільність, закриті готелі, обмеження), ринкових трендів і важливих заяв, нових рейсів чи відновлення напрямків; "regular" для всього іншого: акції, знижки, гарячі тури, ціни, готелі, вебінари, анонси.
— "title": одне речення-заголовок. "summary": 1-3 речення суті з конкретикою (дати, країни, суми, ціни, відсотки, номери рейсів де є). "action": що має зробити агентство (одне речення), якщо це очевидно з тексту, інакше порожній рядок.
— "sources": ідентифікатори повідомлень (поле id у вхідних даних, наприклад "m12"), на яких ґрунтується пункт. Лише ті, що справді згадані. Пункт про конкретне повідомлення зобов'язаний містити його id.
— Сортуй news: спершу "critical", далі "important", далі "regular".
— Мова відповіді: українська.`;

const SELECT_SYSTEM_PROMPT = `Ти особистий секретар директора турагентства в Україні. Поверни JSON лише з полями "useful", "bestOffer" і "closing" (поле "news" може бути порожнім):
— "useful": одна корисна інформація для агентства і клієнтів: практичний факт, порада, зміна правил чи умова, якої немає на сайті. Не обов'язково найважливіша новина. "title" до 90 символів, "summary" до 140 символів з конкретикою, "sources" — ідентифікатори повідомлень (поле id, наприклад "m12"). Або null, якщо такої немає.
— "bestOffer": один пост із найкращою пропозицією дня для агентства: екзотичні напрямки, дорогі та елітні готелі, преміальні тури. Лише "sources" з одним id поста; текст поста береться без змін. Або null, якщо такого поста немає.
— "closing": одна коротка фраза наприкінці (до 120 символів): запросити підписатися на Telegram-канал і Instagram та поділитися з другом. Формулюй по-різному, без шаблону.
Лише факти з повідомлень, нічого не вигадуй. Мова відповіді: українська.`;

interface RawNews {
    importance?: unknown;
    title?: unknown;
    summary?: unknown;
    action?: unknown;
    sources?: unknown;
}

interface RawSpotlight {
    title?: unknown;
    summary?: unknown;
    sources?: unknown;
}

interface RawDigest {
    news?: unknown;
    useful?: unknown;
    bestOffer?: unknown;
    closing?: unknown;
}

function postUrl(post: ChannelPost): string {
    return post.url ?? `https://t.me/${post.id}`;
}

/** Numbers the posts ("m1"…) and renders the model input for one batch. Every given post is rendered; batching bounds the size. */
export function buildPrompt(posts: DigestInputPost[], hours: number, windowLabel?: string): { prompt: string; byId: Map<string, DigestInputPost> } {
    const byId = indexPosts(posts);
    const blocks: string[] = [];
    for (const [id, post] of byId) {
        blocks.push(`[id: ${id}] [${post.label}] ${post.date}${post.hasMedia ? " | є медіа" : ""}\n${post.text.slice(0, MAX_POST_CHARS)}`);
    }
    return {
        prompt: `Повідомлення ${windowLabel ?? `за останні ${hours} год`} (${blocks.length} шт.):\n\n${blocks.join("\n\n---\n\n")}`,
        byId,
    };
}

/** Numbers the posts ("m1"…) in order; the ids returned to the model. */
function indexPosts(posts: DigestInputPost[]): Map<string, DigestInputPost> {
    const byId = new Map<string, DigestInputPost>();
    for (const post of posts) byId.set(`m${byId.size + 1}`, post);
    return byId;
}

/** Splits posts into batches within BATCH_INPUT_MAX rendered chars; a single post never splits across calls. */
export function chunkPosts(posts: DigestInputPost[]): DigestInputPost[][] {
    const chunks: DigestInputPost[][] = [];
    let current: DigestInputPost[] = [];
    let currentLen = 0;
    for (const post of posts) {
        const len = Math.min(post.text.length, MAX_POST_CHARS) + 120;
        if (current.length > 0 && currentLen + len > BATCH_INPUT_MAX) {
            chunks.push(current);
            current = [];
            currentLen = 0;
        }
        current.push(post);
        currentLen += len;
    }
    if (current.length > 0) chunks.push(current);
    return chunks;
}

/** Compact one-line-per-post list for choosing useful/bestOffer/closing after all news are written. */
export function buildSelectionPrompt(posts: DigestInputPost[]): { prompt: string; byId: Map<string, DigestInputPost> } {
    const byId = indexPosts(posts);
    const lines: string[] = [];
    for (const [id, post] of byId) {
        lines.push(`[id: ${id}] [${post.label}] ${post.date}: ${post.text.slice(0, SELECT_SNIPPET_MAX).replace(/\s+/g, " ").trim()}`);
    }
    return { prompt: `Повідомлення (${lines.length} шт.):\n\n${lines.join("\n")}`, byId };
}

function asString(value: unknown, max: number): string {
    return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function sentence(text: string): string {
    const flat = text.replace(/\s+/g, " ").trim();
    return /[.!?…]$/.test(flat) ? flat : `${flat}.`;
}

/** Maps source ids to real post links plus external links from those posts; drops unknown ids. */
export function resolveLinks(sourceIds: unknown, byId: Map<string, DigestInputPost>): { operators: string[]; links: NewsLink[] } {
    const operators: string[] = [];
    const postLinks: NewsLink[] = [];
    const extraLinks: NewsLink[] = [];
    const seen = new Set<string>();
    const ids = Array.isArray(sourceIds) ? sourceIds : [];
    for (const rawId of ids) {
        const post = typeof rawId === "string" ? byId.get(rawId.trim()) : undefined;
        if (!post) continue;
        if (!operators.includes(post.label)) operators.push(post.label);
        const url = postUrl(post);
        if (!seen.has(url)) {
            seen.add(url);
            postLinks.push({ label: post.label, url });
        }
        for (const link of post.links) {
            if (seen.has(link) || /^https?:\/\/t\.me\//i.test(link)) continue;
            seen.add(link);
            extraLinks.push({ label: linkLabel(link), url: link });
        }
    }
    return { operators, links: [...postLinks, ...extraLinks.slice(0, MAX_LINKS_PER_ITEM)] };
}

function linkLabel(url: string): string {
    try {
        return new URL(url).hostname.replace(/^www\./, "");
    } catch {
        return "посилання";
    }
}

/** Keeps a spotlight only if it cites real posts. */
function parseSpotlight(raw: unknown, byId: Map<string, DigestInputPost>): DigestSpotlight | null {
    if (!raw || typeof raw !== "object") return null;
    const item = raw as RawSpotlight;
    const title = asString(item.title, SPOTLIGHT_TITLE_MAX);
    const summary = asString(item.summary, SPOTLIGHT_SUMMARY_MAX);
    if (!title || !summary) return null;
    const { links } = resolveLinks(item.sources, byId);
    return links.length > 0 ? { title, summary, links, sourceIds: validSourceIds(item.sources, byId) } : null;
}

/** Best offer is the verbatim text of the first cited post that has text; the model only picks the post. */
function parseBestOffer(raw: unknown, byId: Map<string, DigestInputPost>): DigestOffer | null {
    if (!raw || typeof raw !== "object") return null;
    const ids = Array.isArray((raw as RawSpotlight).sources) ? ((raw as RawSpotlight).sources as unknown[]) : [];
    for (const id of ids) {
        const post = typeof id === "string" ? byId.get(id) : undefined;
        if (post && post.text.trim()) return { text: post.text.trim(), links: resolveLinks([id], byId).links, sourceIds: [post.id] };
    }
    return null;
}

/** Source ids that exist in byId, mapped to real post ids ("<channel>/<number>") in citation order without duplicates. */
function validSourceIds(raw: unknown, byId: Map<string, DigestInputPost>): string[] {
    const ids = Array.isArray(raw) ? raw : [];
    const out: string[] = [];
    for (const rawId of ids) {
        const post = typeof rawId === "string" ? byId.get(rawId.trim()) : undefined;
        if (post && !out.includes(post.id)) out.push(post.id);
    }
    return out;
}

interface DigestSelection {
    useful: DigestSpotlight | null;
    bestOffer: DigestOffer | null;
    closing: string;
}

/** Validates the "news" portion of a model answer; unknown sources are dropped, bad items skipped. */
function parseNews(raw: RawDigest, byId: Map<string, DigestInputPost>): DigestNewsItem[] {
    const items = Array.isArray(raw.news) ? (raw.news as RawNews[]) : [];
    const news: DigestNewsItem[] = [];
    for (const item of items) {
        const title = asString(item?.title, 300);
        const summary = asString(item?.summary, 1200);
        if (!title || !summary) continue;
        const { operators, links } = resolveLinks(item.sources, byId);
        news.push({
            importance: item.importance === "critical" || item.importance === "important" ? item.importance : "regular",
            title,
            summary,
            action: asString(item.action, 400),
            operators,
            links,
            sourceIds: validSourceIds(item.sources, byId),
        });
    }
    return news;
}

/** Validates the useful/bestOffer/closing portion of a model answer. */
function parseSelection(raw: RawDigest, byId: Map<string, DigestInputPost>): DigestSelection {
    return {
        useful: parseSpotlight(raw.useful, byId),
        bestOffer: parseBestOffer(raw.bestOffer, byId),
        closing: asString(raw.closing, CLOSING_MAX),
    };
}

/** Sorts news, builds the spoken script and assembles the result. */
function assembleResult(headline: string, news: DigestNewsItem[], selection: DigestSelection): DigestResult {
    const sorted = [...news].sort((a, b) => IMPORTANCE_RANK[a.importance] - IMPORTANCE_RANK[b.importance]);
    const script = [
        `${headline}.`,
        ...(sorted.length === 0 ? ["Новин за добу немає."] : []),
        ...sorted.map((item) => [item.title, item.summary, item.action].filter(Boolean).map(sentence).join(" ")),
        selection.useful && `Корисна інформація. ${sentence(selection.useful.title)} ${sentence(selection.useful.summary)}`,
        selection.bestOffer && `Найкраща пропозиція дня. ${sentence(selection.bestOffer.text)}`,
        selection.closing,
    ]
        .filter(Boolean)
        .join(" ");
    return { headline, news: sorted, useful: selection.useful, bestOffer: selection.bestOffer, script };
}

/** Validates a full single-answer model output into a DigestResult; unknown sources are dropped, bad items skipped. */
export function parseDigest(raw: RawDigest, byId: Map<string, DigestInputPost>, headline: string): DigestResult {
    return assembleResult(headline, parseNews(raw, byId), parseSelection(raw, byId));
}

async function generateNews(prompt: string, model?: string): Promise<RawDigest> {
    return (await chatJson({ system: NEWS_SYSTEM_PROMPT, user: prompt, service: "digest", temperature: 0.2, model })) as RawDigest;
}

async function generateSelection(prompt: string, model?: string): Promise<RawDigest> {
    return (await chatJson({ system: SELECT_SYSTEM_PROMPT, user: prompt, service: "digest", temperature: 0.2, model })) as RawDigest;
}

/** Day label in Kyiv time, e.g. "21 жовтня". */
export function kyivDateLabel(now: Date = new Date()): string {
    return now.toLocaleDateString("uk-UA", { day: "numeric", month: "long", timeZone: "Europe/Kyiv" });
}

/** Deterministic item for a post the model never covered: verbatim text, nothing invented, with its source link. */
function fallbackItem(post: DigestInputPost, byId: Map<string, DigestInputPost>, localId: string): DigestNewsItem {
    const text = post.text.trim();
    const firstLine = text.split(/\r?\n/)[0]?.trim() || "";
    const { operators, links } = resolveLinks([localId], byId);
    return {
        importance: "regular",
        title: (firstLine || `${post.label}: допис із медіа без тексту`).slice(0, 300),
        summary: text ? text.slice(0, 1200) : "Пост містить лише медіа, без текстового опису.",
        action: "",
        operators,
        links,
        sourceIds: [post.id],
    };
}

/**
 * Builds the digest from posts — every post exactly once in the report.
 * Posts are split into batches (one model call per batch) so the output budget never forces a drop;
 * after each pass the cited post ids are checked against the input and uncovered posts are asked
 * about again (repair rounds), falling back to a verbatim item. A truncated answer in a small
 * batch fails loudly instead of halving the input.
 */
export async function buildDigest(
    posts: DigestInputPost[],
    hours: number,
    windowLabel?: string,
    dateLabel: string = kyivDateLabel(),
    model?: string,
): Promise<DigestResult> {
    const sorted = [...posts].sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
    const headline = `ГОЛОВНЕ на сьогодні ${dateLabel}`;
    if (sorted.length === 0) return assembleResult(headline, [], { useful: null, bestOffer: null, closing: "" });

    const news: DigestNewsItem[] = [];
    const covered = new Set<string>();
    const digestBatch = async (batch: DigestInputPost[], partOf: string): Promise<void> => {
        const { prompt, byId } = buildPrompt(batch, hours, windowLabel);
        const items = parseNews(await generateNews(partOf ? `${prompt}\n\n(${partOf})` : prompt, model), byId);
        for (const item of items) {
            news.push(item);
            for (const postId of item.sourceIds ?? []) covered.add(postId);
        }
    };
    const digestAll = async (targets: DigestInputPost[]): Promise<void> => {
        const chunks = chunkPosts(targets);
        for (let i = 0; i < chunks.length; i += 1) {
            await digestBatch(chunks[i], chunks.length > 1 ? `частина ${i + 1} з ${chunks.length}: узагальни ТІЛЬКИ ці повідомлення, кожне — окремим пунктом` : "");
        }
    };

    await digestAll(sorted);
    for (let round = 1; round <= MAX_REPAIR_ROUNDS; round += 1) {
        const uncovered = sorted.filter((post) => !covered.has(post.id));
        if (uncovered.length === 0) break;
        console.error(`[asist] ${uncovered.length} posts not covered by the model, repair round ${round}`);
        await digestAll(uncovered);
    }
    const fullById = indexPosts(sorted);
    const fullIdByPostId = new Map([...fullById].map(([localId, post]) => [post.id, localId]));
    for (const post of sorted.filter((item) => !covered.has(item.id))) {
        news.push(fallbackItem(post, fullById, fullIdByPostId.get(post.id) as string));
    }

    let selection: DigestSelection = { useful: null, bestOffer: null, closing: "" };
    try {
        const selectionPrompt = buildSelectionPrompt(sorted);
        selection = parseSelection(await generateSelection(selectionPrompt.prompt, model), selectionPrompt.byId);
    } catch (error) {
        // News coverage is already complete; a failed selection must not lose the digest.
        console.error("[asist] digest selection failed, sending news without useful/offer:", error);
    }
    return assembleResult(headline, news, selection);
}
