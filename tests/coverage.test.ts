import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { buildDigest, chunkPosts, type DigestInputPost } from "../src/digest.js";

const fetchMock = vi.fn();

function answer(content: string) {
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
}

let n = 0;
function post(text: string, extra: Partial<DigestInputPost> = {}): DigestInputPost {
    n += 1;
    return {
        id: `chan/${n}`,
        channel: "chan",
        date: "2026-10-23T08:00:00.000Z",
        text,
        links: [],
        hasMedia: false,
        label: "chan",
        ...extra,
    };
}

/** Model stand-in: news calls cite every post whose text contains "CITED" (first call only the first one, if `skipSecond`); selection calls return an empty selection. */
const newsCallCount = { value: 0 };
function mockModel(opts: { skipSecond?: boolean; alwaysSkip?: boolean } = {}) {
    newsCallCount.value = 0;
    fetchMock.mockImplementation(async (_url: string, init: { body: string }) => {
        const body = JSON.parse(init.body);
        const system = String(body.messages[0]?.content ?? "");
        const user = String(body.messages[1]?.content ?? "");
        if (system.includes('"useful"')) {
            return answer(JSON.stringify({ useful: null, bestOffer: null, closing: "Підписуйтесь." }));
        }
        newsCallCount.value += 1;
        const ids = [...user.matchAll(/\[id: (m\d+)\]/g)].map((m) => m[1]);
        const cited =
            opts.alwaysSkip || (opts.skipSecond && newsCallCount.value === 1)
                ? ids.filter((id) => user.includes("CITED") && user.indexOf(`[id: ${id}]`) < user.indexOf("CITED"))
                : ids.filter((id) => user.includes("CITED") || !/\nCITED_MISSING/.test(user));
        const items = cited.map((id) => ({
            importance: "regular",
            title: `Новина ${id}`,
            summary: "Суть новини.",
            action: "",
            sources: [id],
        }));
        return answer(JSON.stringify({ news: items, useful: null, bestOffer: null, closing: "Підписуйтесь." }));
    });
}

beforeEach(() => {
    n = 0;
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("OPENROUTER_API_KEY", "test-key");
    vi.stubEnv("OPENROUTER_MODEL", "");
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
});

describe("chunkPosts", () => {
    it("keeps every post in exactly one batch", () => {
        const posts = Array.from({ length: 30 }, () => post("x".repeat(1700)));
        const chunks = chunkPosts(posts);
        expect(chunks.length).toBe(2);
        expect(chunks.flat()).toHaveLength(30);
    });
});

describe("full coverage", () => {
    it("asks about every post even on busy days (several batches, nothing dropped)", async () => {
        const posts = Array.from({ length: 30 }, () => post("CITED новина " + "y".repeat(1700)));
        mockModel();
        const digest = await buildDigest(posts, 24, "за 23 жовтня", "23 жовтня");

        expect(digest.news).toHaveLength(30);
        expect(new Set(digest.news.flatMap((item) => item.sourceIds ?? []))).toEqual(new Set(posts.map((p) => p.id)));
        expect(fetchMock).toHaveBeenCalledTimes(3); // 2 news batches + 1 selection
        const firstUser = String(JSON.parse(fetchMock.mock.calls[0][1].body).messages[1].content);
        expect(firstUser).toContain("частина 1 з 2");
    });

    it("repairs posts the model never cites", async () => {
        const posts = [post("CITED перша новина"), post("CITED друга новина")];
        mockModel({ skipSecond: true });
        const digest = await buildDigest(posts, 24, "за 23 жовтня", "23 жовтня");

        expect(digest.news).toHaveLength(2);
        expect(digest.news.map((item) => item.title).sort()).toEqual(["Новина m1", "Новина m1"]); // repair prompts renumber per call
        expect(new Set(digest.news.flatMap((item) => item.sourceIds ?? []))).toEqual(new Set(posts.map((p) => p.id)));
        expect(fetchMock).toHaveBeenCalledTimes(3); // 1 news + 1 repair + 1 selection
    });

    it("falls back to the verbatim post text when the model keeps ignoring it", async () => {
        const posts = [post("CITED перша новина"), post("друга новина без мітки")];
        mockModel({ alwaysSkip: true });
        const digest = await buildDigest(posts, 24, "за 23 жовтня", "23 жовтня");

        expect(digest.news).toHaveLength(2);
        const fallback = digest.news.find((item) => item.title.includes("друга новина"));
        expect(fallback?.summary).toBe("друга новина без мітки");
        expect(fallback?.links.map((link) => link.url)).toContain("https://t.me/chan/2");
    });

    it("keeps media-only posts with a link instead of dropping them", async () => {
        const posts = [post("CITED перша новина"), post("", { hasMedia: true })];
        mockModel({ alwaysSkip: true });
        const digest = await buildDigest(posts, 24, "за 23 жовтня", "23 жовтня");

        expect(digest.news).toHaveLength(2);
        const media = digest.news.find((item) => item.summary.includes("лише медіа"));
        expect(media?.links.map((link) => link.url)).toContain("https://t.me/chan/2");
    });
});
