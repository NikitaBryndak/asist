import { describe, it, expect, vi } from "vitest";
import { normalizeChannelUsername, parseChannelPage } from "../src/scrape.js";
import { buildPrompt, parseDigest, type DigestInputPost } from "../src/digest.js";
import { formatLinksMessages, formatNumberPrompt, formatQuotaAlert } from "../src/format.js";
import { chunkText, extractLinear16Pcm, pcmToMp3, speak } from "../src/tts.js";
import { resolveChannels, DEFAULT_CHANNELS } from "../src/channels.js";
import { resolveRecipients } from "../src/recipients.js";
import { GoogleCloudTtsHttpError, QuotaExhaustedError, inspectFailure, retryDelayMs } from "../src/quota.js";
import { notifyFailure } from "../src/run.js";
import { sendText as realSendText } from "../src/telegram.js";

vi.mock("../src/telegram.js", () => ({ sendText: vi.fn(async () => undefined), sendAudioFile: vi.fn(async () => undefined) }));
vi.mock("@vercel/oidc", () => ({ getVercelOidcToken: async () => "test-vercel-oidc-token" }));
vi.mock("google-auth-library", () => ({
    ExternalAccountClient: {
        fromJSON: () => ({ getAccessToken: async () => ({ token: "test-google-access-token" }) }),
    },
}));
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

    it("retains source URLs in the speech script and text digest until the TTS boundary", () => {
        const offer = { ...post("b_channel/2", "Beta"), text: "Пропозиція https://example.com/deal." };
        const digest = parseDigest({ closing: "C", bestOffer: { sources: ["m1"] }, news: [] }, new Map([["m1", offer]]), "H");
        expect(digest.script).toContain("https://example.com/deal");
        expect(formatLinksMessages(digest).join(" ")).toContain("href=\"https://t.me/b_channel/2\"");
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
    const makeWav = (sampleCount: number) => {
        const fmt = Buffer.alloc(16);
        fmt.writeUInt16LE(1, 0); // PCM
        fmt.writeUInt16LE(1, 2); // mono
        fmt.writeUInt32LE(24_000, 4);
        fmt.writeUInt32LE(48_000, 8);
        fmt.writeUInt16LE(2, 12);
        fmt.writeUInt16LE(16, 14);
        const pcm = Buffer.alloc(sampleCount * 2);
        for (let i = 0; i < sampleCount; i++) pcm.writeInt16LE(Math.round(Math.sin(i / 20) * 8000), i * 2);
        const fmtChunk = Buffer.alloc(8 + fmt.length);
        fmtChunk.write("fmt ", 0, 4, "ascii");
        fmtChunk.writeUInt32LE(fmt.length, 4);
        fmt.copy(fmtChunk, 8);
        const dataChunk = Buffer.alloc(8);
        dataChunk.write("data", 0, 4, "ascii");
        dataChunk.writeUInt32LE(pcm.length, 4);
        const header = Buffer.alloc(12);
        header.write("RIFF", 0, 4, "ascii");
        header.writeUInt32LE(4 + fmtChunk.length + dataChunk.length + pcm.length, 4);
        header.write("WAVE", 8, 4, "ascii");
        return Buffer.concat([header, fmtChunk, dataChunk, pcm]);
    };

    it("chunks at sentence/word boundaries under the UTF-8 byte limit without losing text", () => {
        const text = "Перше речення. Друге речення! Третє речення? " + "Довге ".repeat(600) + "кінець.";
        const chunks = chunkText(text, 120);
        expect(chunks.length).toBeGreaterThan(1);
        expect(chunks.every((chunk) => Buffer.byteLength(chunk, "utf8") <= 120)).toBe(true);
        expect(chunks.join(" ").replace(/\s+/g, " ")).toBe(text.replace(/\s+/g, " ").trim());
        expect(/[.!?…]$/.test(chunkText("Перше речення. Друге речення!", 100)[0])).toBe(true);
    });

    it("extracts only 24 kHz mono PCM from Google's LINEAR16 WAV", () => {
        const wav = makeWav(24_000);
        const pcm = extractLinear16Pcm(wav);
        expect(pcm.length).toBe(48_000);
        expect(pcm.readInt16LE(100)).toBe(wav.readInt16LE(wav.indexOf("data") + 8 + 100));
        expect(() => extractLinear16Pcm(Buffer.from("bad"))).toThrow(/invalid WAV/);
    });

    it("uses female Ukrainian WaveNet and strips URLs only from text sent for audio", async () => {
        process.env.GCP_PROJECT_ID = "test-project";
        process.env.GCP_PROJECT_NUMBER = "123456789";
        process.env.GCP_SERVICE_ACCOUNT_EMAIL = "tts@test-project.iam.gserviceaccount.com";
        process.env.GCP_WORKLOAD_IDENTITY_POOL_ID = "vercel";
        process.env.GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID = "vercel";
        const requestBodies: Array<Record<string, unknown>> = [];
        const wav = makeWav(24_000);
        const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
            requestBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
            return new Response(JSON.stringify({ audioContent: wav.toString("base64") }), { status: 200 });
        });
        vi.stubGlobal("fetch", fetchMock);
        try {
            const result = await speak("Перейдіть https://example.com/tour?x=1 щоб прочитати деталі; відкрийте t.me/operator/22 для новин; ще посилання www.travel.ua/deal. Email mail@example.com.");
            expect(result.durationSec).toBe(1);
            expect(result.mp3.length).toBeGreaterThan(1_000);
            expect(result.mp3[0]).toBe(0xff);
            expect(fetchMock).toHaveBeenCalledTimes(1);
            expect(String(fetchMock.mock.calls[0][0])).toBe("https://texttospeech.googleapis.com/v1/text:synthesize");
            expect(requestBodies[0]).toMatchObject({
                input: { text: "Перейдіть щоб прочитати деталі; відкрийте для новин; ще посилання. Email mail@example.com." },
                voice: { languageCode: "uk-UA", name: "uk-UA-Wavenet-B" },
                audioConfig: { audioEncoding: "LINEAR16", sampleRateHertz: 24_000 },
            });
            expect((fetchMock.mock.calls[0][1] as RequestInit).headers).toMatchObject({
                Authorization: "Bearer test-google-access-token",
                "x-goog-user-project": "test-project",
            });
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it("encodes PCM to MP3 even from an odd-offset Buffer", () => {
        const samples = 24_000;
        const pcm = Buffer.alloc(samples * 2 + 1);
        for (let i = 0; i < samples; i++) pcm.writeInt16LE(Math.round(Math.sin(i / 20) * 8000), i * 2 + 1);
        const mp3 = pcmToMp3(pcm.subarray(1));
        expect(mp3.length).toBeGreaterThan(1000);
        expect(mp3[0]).toBe(0xff);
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

describe("Google Cloud TTS quota detection", () => {
    const httpError = (status: number, message: string, details: unknown[] = []) =>
        new GoogleCloudTtsHttpError(status, JSON.stringify({ error: { code: status, message, status: status === 429 ? "RESOURCE_EXHAUSTED" : "UNAVAILABLE", details } }));

    it("treats a daily-cap 429 as hard (no point waiting)", () => {
        const info = inspectFailure(httpError(429, "You exceeded your current quota", [{ quotaId: "RequestsPerDay-FreeTier" }]));
        expect(info).toMatchObject({ quota: true, daily: true, detail: "You exceeded your current quota" });
    });

    it("treats exhausted quota with limit zero as hard", () => {
        const info = inspectFailure(httpError(429, "Quota exceeded for metric X, limit: 0"));
        expect(info).toMatchObject({ quota: true, daily: true });
    });

    it("honours Google's per-minute retry hint and caps waits", () => {
        const info = inspectFailure(httpError(429, "Resource exhausted", [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "12s" }]));
        expect(info).toMatchObject({ quota: true, daily: false, retryAfterMs: 12_000 });
        expect(retryDelayMs(info, 2_000)).toBe(12_000);
        expect(retryDelayMs({ ...info, retryAfterMs: 600_000 }, 2_000)).toBe(30_000);
    });

    it("does not mistake other failures for quota", () => {
        expect(inspectFailure(httpError(503, "overloaded")).quota).toBe(false);
        expect(inspectFailure(new Error("fetch failed")).quota).toBe(false);
    });

    it("speak() stops at once on a hard Google Cloud TTS quota error", async () => {
        const body = JSON.stringify({ error: { code: 429, message: "daily limit", status: "RESOURCE_EXHAUSTED", details: [{ quotaId: "RequestsPerDay-FreeTier" }] } });
        const fetchMock = vi.fn(async () => new Response(body, { status: 429 }));
        vi.stubGlobal("fetch", fetchMock);
        try {
            await expect(speak("Одне коротке речення.")).rejects.toMatchObject({
                name: "QuotaExhaustedError",
                service: "tts",
                provider: "googlecloud",
                daily: true,
            });
            expect(fetchMock).toHaveBeenCalledTimes(1);
        } finally {
            vi.unstubAllGlobals();
        }
    });
});
describe("quota alert delivery", () => {
    const quota = new QuotaExhaustedError("tts", "uk-UA-Wavenet-B", "limit <0>", true, "googlecloud");

    it("renders an escaped notice with the billing link and what is missing", () => {
        const text = formatQuotaAlert(quota);
        expect(text).toContain("https://cloud.google.com/text-to-speech/pricing");
        expect(text).toContain("без аудіо");
        expect(text).toContain("limit &lt;0&gt;");
        expect(formatQuotaAlert(new QuotaExhaustedError("digest", "m", "", false, "openrouter"))).toContain("не створено");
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
