import { describe, it, expect, vi } from "vitest";
import { normalizeChannelUsername, parseChannelPage } from "../src/scrape.js";
import { buildPrompt, parseDigest, type DigestInputPost } from "../src/digest.js";
import { formatLinksMessages, formatNumberPrompt, formatQuotaAlert } from "../src/format.js";
import { chunkText, pcmToMp3, speak } from "../src/tts.js";
import { resolveChannels, DEFAULT_CHANNELS } from "../src/channels.js";
import { resolveRecipients } from "../src/recipients.js";
import { GeminiHttpError, QuotaExhaustedError, inspectFailure, retryDelayMs } from "../src/quota.js";
import { notifyFailure } from "../src/run.js";
import { sendText as realSendText } from "../src/telegram.js";

vi.mock("../src/telegram.js", () => ({ sendText: vi.fn(async () => undefined), sendAudioFile: vi.fn(async () => undefined) }));
const sendText = vi.mocked(realSendText);

const post = (id: string, label: string, links: string[] = []): DigestInputPost => ({
    id,
    channel: id.split("/")[0],
    label,
    date: "2026-10-15T10:00:00+00:00",
    text: "text " + id,
    links,
    hasMedia: false,
});

describe("channel input", () => {
    it("accepts usernames in every common form and rejects junk", () => {
        expect(normalizeChannelUsername("https://t.me/s/SIESTA_travel/6056")).toBe("SIESTA_travel");
        expect(normalizeChannelUsername("@travelon_pro")).toBe("travelon_pro");
        expect(normalizeChannelUsername("t.me/aristeyatour?start=1")).toBe("aristeyatour");
        expect(normalizeChannelUsername("ab")).toBeNull();
        expect(normalizeChannelUsername("+invite-link")).toBeNull();
    });

    it("uses the defaults unless DIGEST_CHANNELS is set, dedupes it case-insensitively and rejects junk", () => {
        expect(resolveChannels("")).toEqual([...DEFAULT_CHANNELS]);
        expect(resolveChannels("@Foo_bar1, foo_bar1\nt.me/other_chan")).toEqual(["Foo_bar1", "other_chan"]);
        expect(() => resolveChannels("ok_channel, x")).toThrow(/invalid channel "x"/);
    });
});

describe("parseChannelPage", () => {
    const html = `
      <div class="tgme_widget_message" data-post="chan_one/12">
        <div class="tgme_widget_message_text">Рядок 1<br/>Рядок 2 <a href="https://example.com/x">link</a> <a href="tg://resolve">tg</a></div>
        <div class="tgme_widget_message_photo_wrap"></div>
        <time datetime="2026-10-15T08:00:00+00:00"></time>
      </div>
      <div class="tgme_widget_message" data-post="chan_one/11">
        <time datetime="2026-10-15T07:00:00+00:00"></time>
      </div>`;

    it("extracts text with line breaks, external links, media flag and the lowest post number", () => {
        const { posts, minId } = parseChannelPage(html, "chan_one");
        expect(posts).toHaveLength(2);
        expect(posts[0]).toMatchObject({ id: "chan_one/12", text: "Рядок 1\nРядок 2 link tg", links: ["https://example.com/x"], hasMedia: true });
        expect(posts[1]).toMatchObject({ text: "", links: [], hasMedia: false });
        expect(minId).toBe(11);
    });
});

describe("digest source resolution", () => {
    const posts = [post("a_channel/1", "Alpha", ["https://a.example/news", "https://t.me/other/5"]), post("b_channel/2", "Beta")];
    const { byId, prompt } = buildPrompt(posts, 24);

    it("numbers posts so the model can cite them", () => {
        expect([...byId.keys()]).toEqual(["m1", "m2"]);
        expect(prompt).toContain("[id: m2] [Beta]");
    });

    it("turns cited ids into real post links plus external links, and drops unknown ids", () => {
        const digest = parseDigest(
            {
                closing: "C",
                news: [
                    { importance: "important", title: "Minor", summary: "s", sources: ["m2"] },
                    { importance: "critical", title: "Major", summary: "s", sources: ["m1", "m2", "m99"] },
                    { importance: "critical", title: "", summary: "dropped", sources: ["m1"] },
                ],
            },
            byId,
            "ГОЛОВНЕ на сьогодні 21 жовтня",
        );
        expect(digest.news.map((n) => n.title)).toEqual(["Major", "Minor"]); // critical first, empty title dropped
        expect(digest.news[0].operators).toEqual(["Alpha", "Beta"]);
        expect(digest.news[0].links).toEqual([
            { label: "Alpha", url: "https://t.me/a_channel/1" },
            { label: "Beta", url: "https://t.me/b_channel/2" },
            { label: "a.example", url: "https://a.example/news" }, // t.me link inside a post is not duplicated as "external"
        ]);
    });

    it("speaks every news item with its action, then the useful item and closing", () => {
        const digest = parseDigest(
            {
                closing: "Підписуйтесь на канал.",
                useful: { title: "Віза", summary: "Нове правило з 1 листопада.", sources: ["m1"] },
                news: [{ importance: "regular", title: "Знижки", summary: "Знижка 10%", action: "Повідомити клієнтів", sources: ["m1"] }],
            },
            byId,
            "ГОЛОВНЕ на сьогодні 21 жовтня",
        );
        expect(digest.script).toBe(
            "ГОЛОВНЕ на сьогодні 21 жовтня. Знижки. Знижка 10%. Повідомити клієнтів. Корисна інформація. Віза. Нове правило з 1 листопада. Підписуйтесь на канал.",
        );
    });

    it("says in the script when no news is cited", () => {
        expect(parseDigest({ closing: "C", news: [] }, byId, "H").script).toBe("H. Новин за добу немає. C");
    });

    it("keeps best offer text verbatim", () => {
        const digest = parseDigest({ closing: "C", bestOffer: { sources: ["m2"] }, news: [] }, byId, "H");
        expect(digest.bestOffer?.text).toBe(byId.get("m2")?.text.trim());
        expect(digest.bestOffer?.links[0].url).toBe("https://t.me/b_channel/2");
    });

    it("drops a best offer that cites no real post", () => {
        const digest = parseDigest(
            {
                closing: "C",
                bestOffer: { sources: ["m99"] },
                news: [],
            },
            byId,
            "H",
        );
        expect(digest.bestOffer).toBeNull();
    });
});

describe("number prompt footer", () => {
    const newsItem = (importance: string, n: number) => ({ importance, title: `T${n}`, summary: "s", action: "", operators: [], links: [] });
    const digestWith = (news: Array<ReturnType<typeof newsItem>>) => ({ headline: "h", news, useful: null, bestOffer: null, script: "" }) as never;

    it("names the critical numbers first and explains the 180-character text", () => {
        const text = formatNumberPrompt(digestWith([newsItem("critical", 1), newsItem("regular", 2), newsItem("critical", 3)]));
        expect(text).toContain("Найважливіше: 1, 3");
        expect(text).toContain("(1–3)");
        expect(text).toContain("180");
        expect(text).toContain("для поста");
    });

    it("falls back to important items when nothing is critical", () => {
        const text = formatNumberPrompt(digestWith([newsItem("regular", 1), newsItem("important", 2)]));
        expect(text).toContain("Найважливіше: 2");
    });

    it("still asks for numbers when every item is regular", () => {
        const text = formatNumberPrompt(digestWith([newsItem("regular", 1), newsItem("regular", 2)]));
        expect(text).not.toContain("Найважливіше");
        expect(text).toContain("(1–2)");
    });
});

describe("Telegram formatting", () => {
    it("escapes HTML in titles and attribute values", () => {
        const [message] = formatLinksMessages({
            headline: "H",
            script: "",
            useful: null,
            bestOffer: null,
            news: [{ importance: "critical", title: "A <b> & B", summary: "x", action: "", operators: [], links: [{ label: "L<", url: 'https://e.com/?a="1"&b=2' }] }],
        });
        expect(message).toContain("A &lt;b&gt; &amp; B");
        expect(message).toContain('href="https://e.com/?a=&quot;1&quot;&amp;b=2"');
    });

    it("splits long digests into messages under the Telegram limit and keeps every item", () => {
        const item = (i: number) => ({ importance: "important" as const, title: `T${i}`, summary: "x".repeat(900), action: "", operators: [], links: [] });
        const messages = formatLinksMessages({ headline: "H", script: "", useful: null, bestOffer: null, news: Array.from({ length: 10 }, (_, i) => item(i)) });
        expect(messages.length).toBeGreaterThan(1);
        expect(messages.every((m) => m.length <= 4096)).toBe(true);
        expect(messages.join("")).toContain("T9");
    });

    it("says so when there is no news", () => {
        expect(formatLinksMessages({ headline: "H", script: "", useful: null, bestOffer: null, news: [] })[0]).toContain("немає");
    });
});

describe("text-to-speech helpers", () => {
    it("chunks at sentence boundaries without losing text", () => {
        const text = "Перше речення. Друге речення! Третє речення? " + "Довге ".repeat(50) + "кінець.";
        const chunks = chunkText(text, 120);
        expect(chunks.length).toBeGreaterThan(1);
        expect(chunks[0].endsWith(".") || chunks[0].endsWith("!") || chunks[0].endsWith("?")).toBe(true);
        expect(chunks.join(" ").replace(/\s+/g, " ")).toBe(text.replace(/\s+/g, " ").trim());
    });

    it("encodes PCM to MP3 even from an odd-offset Buffer", () => {
        const samples = 24_000; // 1 s
        const pcm = Buffer.alloc(samples * 2 + 1);
        for (let i = 0; i < samples; i++) pcm.writeInt16LE(Math.round(Math.sin(i / 20) * 8000), i * 2 + 1);
        const mp3 = pcmToMp3(pcm.subarray(1));
        expect(mp3.length).toBeGreaterThan(1000);
        expect(mp3[0]).toBe(0xff); // MPEG frame sync
    });
});

describe("recipients", () => {
    it("merges the list and the legacy single id, dedupes, keeps the owner first", () => {
        expect(resolveRecipients("111111, 222222 333333", "222222")).toEqual(["111111", "222222", "333333"]);
        expect(resolveRecipients(undefined, "-1001234567")).toEqual(["-1001234567"]);
    });

    it("rejects missing or malformed ids instead of silently sending nowhere", () => {
        expect(() => resolveRecipients(undefined, undefined)).toThrow(/not configured/);
        expect(() => resolveRecipients("@someone", undefined)).toThrow(/Invalid Telegram chat id/);
    });
});

describe("all-news digest parsing", () => {
    const raw = (importance: string, n: number) => ({ importance, title: `T${n}`, summary: `S${n}`, sources: [] as string[] });

    it("keeps every item (no top-10 cap), orders critical > important > regular and downgrades unknown importance to regular", () => {
        const news = [
            ...Array.from({ length: 12 }, (_, i) => raw("regular", i)),
            raw("important", 100),
            raw("whatever", 101),
            raw("critical", 102),
        ];
        const digest = parseDigest({ closing: "C", news }, new Map(), "H");
        expect(digest.news).toHaveLength(15);
        expect(digest.news.map((n) => n.importance).slice(0, 2)).toEqual(["critical", "important"]);
        expect(digest.news.slice(2).every((n) => n.importance === "regular")).toBe(true);

    });
});

describe("Gemini quota detection", () => {
    // Shapes: the SDK's GoogleGenerativeAIFetchError (status + errorDetails) and our GeminiHttpError (status + raw body).
    const sdkError = (status: number, message: string, errorDetails?: unknown) => Object.assign(new Error(`Error fetching from https://x/y: [${status}] ${message}`), { status, errorDetails });

    it("treats a daily-cap 429 as hard (no point waiting)", () => {
        const info = inspectFailure(
            sdkError(429, "You exceeded your current quota", [{ violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier" }] }]),
        );
        expect(info).toMatchObject({ quota: true, daily: true, detail: "You exceeded your current quota" });
    });

    it("treats a model without free quota (limit: 0) as hard", () => {
        const body = JSON.stringify({ error: { code: 429, message: "Quota exceeded for metric X, limit: 0", status: "RESOURCE_EXHAUSTED" } });
        expect(inspectFailure(new GeminiHttpError(429, body, "Gemini TTS"))).toMatchObject({ quota: true, daily: true });
    });

    it("treats a per-minute 429 as retryable and honours Google's retry hint, capped", () => {
        const info = inspectFailure(sdkError(429, "Resource exhausted", [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "12s" }]));
        expect(info).toMatchObject({ quota: true, daily: false, retryAfterMs: 12_000 });
        expect(retryDelayMs(info, 2_000)).toBe(12_000);
        expect(retryDelayMs({ ...info, retryAfterMs: 600_000 }, 2_000)).toBe(30_000);
    });

    it("does not mistake other failures for quota", () => {
        expect(inspectFailure(sdkError(503, "overloaded")).quota).toBe(false);
        expect(inspectFailure(new Error("fetch failed")).quota).toBe(false);
    });

    it("speak() stops at once with QuotaExhaustedError on a hard 429 instead of retrying", async () => {
        process.env.GEMINI_API_KEY = "test-key";
        const body = JSON.stringify({ error: { code: 429, message: "daily limit", status: "RESOURCE_EXHAUSTED", details: [{ quotaId: "RequestsPerDay-FreeTier" }] } });
        const fetchMock = vi.fn(async () => new Response(body, { status: 429 }));
        vi.stubGlobal("fetch", fetchMock);
        try {
            await expect(speak("Одне коротке речення.")).rejects.toMatchObject({ name: "QuotaExhaustedError", service: "tts", daily: true });
            expect(fetchMock).toHaveBeenCalledTimes(1);
        } finally {
            vi.unstubAllGlobals();
        }
    });
});

describe("quota alert delivery", () => {
    const quota = new QuotaExhaustedError("tts", "gemini-2.5-pro-preview-tts", "limit <0>", true);

    it("renders an escaped notice with the billing link and what is missing", () => {
        const text = formatQuotaAlert(quota);
        expect(text).toContain("https://ai.google.dev/gemini-api/docs/billing");
        expect(text).toContain("без аудіо");
        expect(text).toContain("limit &lt;0&gt;");
        expect(formatQuotaAlert(new QuotaExhaustedError("digest", "m", "", false))).toContain("не створено");
    });

    it("sends the quota notice to every recipient, even when one of them is unreachable", async () => {
        process.env.TELEGRAM_CHAT_IDS = "111111,222222";
        sendText.mockReset();
        sendText.mockRejectedValueOnce(new Error("blocked"));
        await notifyFailure(quota);
        expect(sendText.mock.calls.map((c) => c[0])).toEqual(["111111", "222222"]);
    });

    it("keeps ordinary failures owner-only", async () => {
        process.env.TELEGRAM_CHAT_IDS = "111111,222222";
        sendText.mockReset();
        await notifyFailure(new Error("boom"));
        expect(sendText.mock.calls.map((c) => c[0])).toEqual(["111111"]);
    });
});
