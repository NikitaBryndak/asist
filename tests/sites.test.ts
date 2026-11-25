import { describe, it, expect, vi, afterEach } from "vitest";
import { parseWpPost, scrapeSite } from "../src/sites.js";

const SITE = "https://www.avianews.com";

function wpPost(id: number, dateGmt: string, extra: { title?: string; content?: string } = {}) {
    return {
        id,
        date_gmt: dateGmt,
        link: `https://www.avianews.com/world/2026/11/25/post-${id}/`,
        title: { rendered: extra.title ?? `Title ${id}` },
        content: { rendered: extra.content ?? `<p>Body ${id}</p>` },
    };
}

function jsonResponse(body: unknown, totalPages = 1) {
    return new Response(JSON.stringify(body), { status: 200, headers: { "x-wp-totalpages": String(totalPages) } });
}

afterEach(() => {
    vi.unstubAllGlobals();
});

describe("parseWpPost", () => {
    it("builds a post with the article url, decoded title, plain-text body and only external links", () => {
        const post = parseWpPost(
            wpPost(7, "2026-11-25T16:13:25", {
                title: "Ryanair &#8211; seats",
                content: '<p>First<br>line</p><p>See <a href="https://example.org/x">src</a> and <a href="https://www.avianews.com/other/">own</a></p>',
            }),
            SITE,
        );
        expect(post).toMatchObject({
            id: "avianews.com/7",
            channel: "avianews.com",
            date: "2026-11-25T16:13:25Z",
            url: "https://www.avianews.com/world/2026/11/25/post-7/",
            links: ["https://example.org/x"],
            hasMedia: false,
        });
        expect(post.text).toBe("Ryanair – seats\n\nFirst\nline\n\nSee src and own");
    });
});

describe("scrapeSite", () => {
    it("pages through the API and keeps only articles inside the exact window", async () => {
        const since = Date.parse("2026-11-25T00:00:00Z");
        const until = Date.parse("2026-11-26T00:00:00Z");
        const firstPage = Array.from({ length: 20 }, (_, i) => wpPost(100 - i, "2026-11-25T12:00:00"));
        const secondPage = [wpPost(50, "2026-11-24T23:00:00")]; // inside the margin of the API filter, outside the window
        const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse(firstPage, 2)).mockResolvedValueOnce(jsonResponse(secondPage, 2));
        vi.stubGlobal("fetch", fetchMock);

        const result = await scrapeSite(SITE, since, until);

        expect(result.error).toBeUndefined();
        expect(result.posts).toHaveLength(20);
        expect(result.posts.map((p) => p.id)).not.toContain("avianews.com/50");
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(String(fetchMock.mock.calls[1][0])).toContain("page=2");
    });

    it("reports an HTTP failure instead of returning a silently partial result", async () => {
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("nope", { status: 503 })));
        const result = await scrapeSite(SITE, 0, Date.now());
        expect(result.error).toBe("HTTP 503");
        expect(result.posts).toEqual([]);
    });
});
