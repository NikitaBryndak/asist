import { GoogleGenerativeAI, SchemaType, type Schema } from "@google/generative-ai";
import { inspectFailure, retryDelayMs, toQuotaError } from "./quota.js";
import type { ChannelPost } from "./scrape.js";

/**
 * Gemini headline-news digest over scraped channel posts.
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
}

export interface DigestSpotlight {
    title: string;
    summary: string;
    links: NewsLink[];
}

export interface DigestOffer {
    /** Verbatim text of the chosen channel post, unchanged. */
    text: string;
    links: NewsLink[];
}

export interface DigestResult {
    /** Spoken and printed title: "ГОЛОВНЕ на сьогодні <дата>". */
    headline: string;
    news: DigestNewsItem[];
    useful: DigestSpotlight | null;
    bestOffer: DigestOffer | null;
    /** Plain text for text-to-speech (no URLs/markup): headline, announcement, useful item, closing. */
    script: string;
}

export interface DigestInputPost extends ChannelPost {
    /** Human label of the channel/operator. */
    label: string;
}

const MODEL = "gemini-2.5-flash";
const MAX_POST_CHARS = 1500;
const MAX_INPUT_CHARS = 600_000;
const CALL_TIMEOUT_MS = 90_000;
const ATTEMPTS = 3;
/** Spoken parts stay short so the whole audio runs about one minute. */
const ANNOUNCEMENT_MAX = 400;
const SPOTLIGHT_TITLE_MAX = 90;
const SPOTLIGHT_SUMMARY_MAX = 140;
const CLOSING_MAX = 120;
/** External links kept per news item besides the source posts. */
const MAX_LINKS_PER_ITEM = 5;
const IMPORTANCE_RANK: Record<NewsImportance, number> = { critical: 0, important: 1, regular: 2 };

const SYSTEM_PROMPT = `Ти особистий секретар директора турагентства в Україні. Директор стежить за десятками туроператорів у Telegram і не встигає читати. Щодня вона записує хвилинний голосовий анонс і публікує текстовий дайджест. Поверни JSON з полями:
- "announcement": анонс для озвучення, 2-4 речення: найважливіше, що сталося за добу або буде найближчими днями. Без URL, емодзі, списків. До 400 символів.
- "news": ПОВНА текстова вижимка УСІХ новин з каналів за добу, без дублів. Нічого не пропускай і не відфільтровуй за важливістю. Охопи кожне повідомлення, яке містить інформацію: безпека і логістика, зміни правил, умови співпраці, ситуація в напрямках, ринкові тренди, а також акції, знижки, гарячі тури, ціни, готелі, нові формати турів, вебінари, анонси. Пропускай лише повідомлення без змісту (самі привітання чи подяки) і точні дублікати.
- "useful": одна корисна інформація для агентства і клієнтів: практичний факт, порада, зміна правил чи умова, якої немає на сайті. Не обов'язково найважливіша новина. Або null, якщо такої немає.
- "bestOffer": один пост з каналів з найкращою пропозицією дня для агентства: екзотичні напрямки, дорогі та елітні готелі, преміальні тури. Обирай найжирнішу пропозицію, а не найдешевшу. Лише "sources" з одним id поста. Або null, якщо жодного поста з туром чи готелем немає.
- "closing": одна коротка фраза наприкінці (до 120 символів): запросити підписатися на Telegram-канал і Instagram та поділитися з другом. Формулюй по-різному, без шаблону.
Для "useful": "title" до 90 символів, "summary" до 140 символів з конкретикою, "sources" - ідентифікатори повідомлень. Для "bestOffer" повертай лише "sources": текст поста береться без змін.
Правила:
- Лише факти з повідомлень. Нічого не вигадуй. Ціну не вигадуй і не переводь в іншу валюту.
- Для кожної новини "importance": "critical" для безпеки і логістики (тривоги, затримки на кордоні, закриті чи скасовані рейси, зміни в аеропортах), змін правил (візи, документи, страхування, митниця, податки, штрафи за анулювання), фінансових ризиків і закриття чи змін роботи оператора; "important" для змін у співпраці з операторами (комісії, умови оплати, лояльність, нові інструменти), ситуації в напрямках (погода, нестабільність, закриті готелі, обмеження), ринкових трендів і важливих заяв, нових рейсів чи відновлення напрямків; "regular" для всього іншого: акції, знижки, гарячі тури, ціни, готелі, вебінари, анонси.
- Одна й та сама тема від кількох операторів: об'єднуй в одну новину, перелічуй операторів і всі їхні джерела (це сигнал важливості).
- "title": одне речення-заголовок. "summary": 1-3 речення суті з конкретикою (дати, країни, суми, ціни, відсотки, номери рейсів де є). "action": що має зробити агентство (одне речення), якщо це очевидно з тексту, інакше порожній рядок.
- "sources": ідентифікатори повідомлень (поле id у вхідних даних, наприклад "m12"), на яких ґрунтується пункт. Лише ті, що справді згадані.
- Сортуй news: спершу "critical", далі "important", далі "regular".
- Мова відповіді: українська.`;

const SPOTLIGHT_SCHEMA: Schema = {
    type: SchemaType.OBJECT,
    nullable: true,
    properties: {
        title: { type: SchemaType.STRING },
        summary: { type: SchemaType.STRING },
        sources: { type: SchemaType.ARRAY, items: { type: SchemaType.STRING } },
    },
    required: ["title", "summary", "sources"],
};

const BEST_OFFER_SCHEMA: Schema = {
    type: SchemaType.OBJECT,
    nullable: true,
    properties: { sources: { type: SchemaType.ARRAY, items: { type: SchemaType.STRING } } },
    required: ["sources"],
};

const RESPONSE_SCHEMA: Schema = {
    type: SchemaType.OBJECT,
    properties: {
        announcement: { type: SchemaType.STRING },
        news: {
            type: SchemaType.ARRAY,
            items: {
                type: SchemaType.OBJECT,
                properties: {
                    importance: { type: SchemaType.STRING, format: "enum", enum: ["critical", "important", "regular"] },
                    title: { type: SchemaType.STRING },
                    summary: { type: SchemaType.STRING },
                    action: { type: SchemaType.STRING },
                    sources: { type: SchemaType.ARRAY, items: { type: SchemaType.STRING } },
                },
                required: ["importance", "title", "summary", "sources"],
            },
        },
        useful: SPOTLIGHT_SCHEMA,
        bestOffer: BEST_OFFER_SCHEMA,
        closing: { type: SchemaType.STRING },
    },
    required: ["announcement", "news", "closing"],
};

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
    announcement?: unknown;
    news?: unknown;
    useful?: unknown;
    bestOffer?: unknown;
    closing?: unknown;
}

function postUrl(post: ChannelPost): string {
    return `https://t.me/${post.id}`;
}

/** Numbers the posts ("m1"…) and renders the model input, capped to MAX_INPUT_CHARS. */
export function buildPrompt(posts: DigestInputPost[], hours: number, windowLabel?: string): { prompt: string; byId: Map<string, DigestInputPost> } {
    const byId = new Map<string, DigestInputPost>();
    const blocks: string[] = [];
    let used = 0;
    for (const post of posts) {
        const id = `m${byId.size + 1}`;
        const block = `[id: ${id}] [${post.label}] ${post.date}${post.hasMedia ? " | є медіа" : ""}\n${post.text.slice(0, MAX_POST_CHARS)}`;
        if (used + block.length > MAX_INPUT_CHARS) break;
        used += block.length;
        byId.set(id, post);
        blocks.push(block);
    }
    return {
        prompt: `Повідомлення ${windowLabel ?? `за останні ${hours} год`} (${blocks.length} шт.):\n\n${blocks.join("\n\n---\n\n")}`,
        byId,
    };
}

function asString(value: unknown, max: number): string {
    return typeof value === "string" ? value.trim().slice(0, max) : "";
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
    return links.length > 0 ? { title, summary, links } : null;
}

/** Best offer is the verbatim text of the first cited post that has text; the model only picks the post. */
function parseBestOffer(raw: unknown, byId: Map<string, DigestInputPost>): DigestOffer | null {
    if (!raw || typeof raw !== "object") return null;
    const ids = Array.isArray((raw as RawSpotlight).sources) ? ((raw as RawSpotlight).sources as unknown[]) : [];
    for (const id of ids) {
        const post = typeof id === "string" ? byId.get(id) : undefined;
        if (post && post.text.trim()) return { text: post.text.trim(), links: resolveLinks([id], byId).links };
    }
    return null;
}

/** Validates the model output into a DigestResult; unknown sources are dropped, bad items skipped. */
export function parseDigest(raw: RawDigest, byId: Map<string, DigestInputPost>, headline: string): DigestResult {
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
        });
    }
    news.sort((a, b) => IMPORTANCE_RANK[a.importance] - IMPORTANCE_RANK[b.importance]);
    const useful = parseSpotlight(raw.useful, byId);
    const bestOffer = parseBestOffer(raw.bestOffer, byId);
    const announcement = asString(raw.announcement, ANNOUNCEMENT_MAX) || news[0]?.title || "Новин за добу немає.";
    const closing = asString(raw.closing, CLOSING_MAX);
    return {
        headline,
        news,
        useful,
        bestOffer,
        script: [
            `${headline}.`,
            announcement,
            useful && `Корисна інформація. ${useful.title}. ${useful.summary}`,
            closing,
        ]
            .filter(Boolean)
            .join(" "),
    };
}

async function generateJson(prompt: string): Promise<RawDigest> {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) throw new Error("GEMINI_API_KEY is not configured");
    const model = new GoogleGenerativeAI(apiKey).getGenerativeModel({
        model: MODEL,
        systemInstruction: SYSTEM_PROMPT,
        generationConfig: { responseMimeType: "application/json", responseSchema: RESPONSE_SCHEMA, temperature: 0.2 },
    });
    let lastError: unknown;
    for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
        try {
            const result = await model.generateContent(prompt, { signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
            return JSON.parse(result.response.text()) as RawDigest;
        } catch (error) {
            lastError = error;
            const info = inspectFailure(error);
            // Daily cap / no free quota: waiting is pointless. A per-minute limit gets the attempts, then counts as exhausted too.
            if (info.quota && (info.daily || attempt === ATTEMPTS)) throw toQuotaError("digest", MODEL, error, info);
            if (attempt < ATTEMPTS) {
                const { promise, resolve } = Promise.withResolvers<void>();
                setTimeout(resolve, retryDelayMs(info, 2_000 * attempt));
                await promise;
            }
        }
    }
    throw lastError instanceof Error ? lastError : new Error("Gemini digest failed");
}

/** Day label in Kyiv time, e.g. "21 жовтня". */
export function kyivDateLabel(now: Date = new Date()): string {
    return now.toLocaleDateString("uk-UA", { day: "numeric", month: "long", timeZone: "Europe/Kyiv" });
}

/** Builds the digest from posts; throws when Gemini is unavailable or returns unparseable JSON. */
export async function buildDigest(posts: DigestInputPost[], hours: number, windowLabel?: string, dateLabel: string = kyivDateLabel()): Promise<DigestResult> {
    const sorted = [...posts].sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
    const { prompt, byId } = buildPrompt(sorted, hours, windowLabel);
    return parseDigest(await generateJson(prompt), byId, `ГОЛОВНЕ на сьогодні ${dateLabel}`);
}
