import { describe, it, expect, vi, afterEach } from "vitest";
import { fetchOriginalText } from "../src/original.js";

const embed = (id: string, text: string) =>
    `<div class="tgme_widget_message" data-post="${id}"><div class="tgme_widget_message_text">${text}</div><time datetime="2026-12-16T10:00:00+00:00"></time></div>`;

afterEach(() => vi.unstubAllGlobals());

describe("original post text", () => {
    it("reads Telegram posts from their embed page and WordPress articles from the REST API", async () => {
        const fetchMock = vi.fn(async (url: string) => {
            if (url.startsWith("https://t.me/gamma_ch/3?embed=1")) return new Response(embed("gamma_ch/3", "Рейс <b>скасовано</b><br>до 20.12"));
            if (url.startsWith("https://www.avianews.com/wp-json/wp/v2/posts/42"))
                return Response.json({ id: 42, date_gmt: "2026-12-16T10:00:00", link: "https://www.avianews.com/a/42", title: { rendered: "Заголовок" }, content: { rendered: "<p>Текст статті</p>" } });
            return new Response("nope", { status: 404 });
        });
        vi.stubGlobal("fetch", fetchMock);

        const one = await fetchOriginalText(["gamma_ch/3"]);
        expect(one).toMatchObject({ text: "Рейс скасовано\nдо 20.12", errors: [] });

        const both = await fetchOriginalText(["gamma_ch/3", "avianews.com/42", "gone_chan/5"]);
        expect(both.posts.map((p) => p.url)).toEqual(["https://t.me/gamma_ch/3", "https://www.avianews.com/a/42"]);
        expect(both.text).toContain("[https://www.avianews.com/a/42]\nЗаголовок\n\nТекст статті");
        expect(both.errors).toEqual(["gone_chan/5: HTTP 404"]);
    });
});
