import { describe, it, expect } from "vitest";
import { callbackData, digestSlides, parseCallbackData, renderSlide } from "../src/carousel.js";
import type { DigestResult } from "../src/digest.js";

const link = (ch: string, n: number) => ({ label: ch, url: `https://t.me/${ch}/${n}` });

const digest: DigestResult = {
    headline: "ГОЛОВНЕ на сьогодні 16 грудня",
    script: "",
    useful: { title: "Порада", summary: "Корисний факт", links: [link("alpha_ch", 1)], sourceIds: ["alpha_ch/1"] },
    bestOffer: { text: "Мальдіви <5*> & SPA", links: [link("beta_ch", 7)] },
    news: [
        { importance: "critical", title: "Рейси", summary: "Скасовано", action: "Повідомити туристів", operators: [], links: [link("gamma_ch", 3), { label: "site.com", url: "https://site.com/x" }], sourceIds: ["gamma_ch/3"] },
        { importance: "regular", title: "Акція", summary: "Знижка", action: "", operators: [], links: [link("delta_ch", 9)] },
    ],
};

describe("digest carousel", () => {
    it("orders useful, offer, then news numbered like the typed-number replies, with source ids", () => {
        const slides = digestSlides(digest);
        expect(slides.map((s) => s.key)).toEqual(["useful", "offer", "news:1", "news:2"]);
        expect(slides[1].sourceIds).toEqual(["beta_ch/7"]); // derived from the link for old stored digests
        expect(slides[2].sourceIds).toEqual(["gamma_ch/3"]);
        expect(slides[3].sourceIds).toEqual(["delta_ch/9"]);
    });

    it("renders one escaped slide with its position and wrap-around Back / Yes / Next buttons", () => {
        const view = renderSlide(digest, "2026-12-16", 1)!;
        expect(view.text).toContain("Мальдіви &lt;5*&gt; &amp; SPA");
        expect(view.text).toContain("2 / 4");
        expect(view.keyboard[0].map((b) => b.text)).toEqual(["⬅️ Назад", "✅ Так", "Далі ➡️"]);
        expect(view.keyboard[0].map((b) => b.callback_data)).toEqual(["n:2026-12-16:0", "y:2026-12-16:1", "n:2026-12-16:2"]);
        const first = renderSlide(digest, "2026-12-16", 0)!;
        expect(first.keyboard[0][0].callback_data).toBe("n:2026-12-16:3");
        const last = renderSlide(digest, "2026-12-16", 3)!;
        expect(last.keyboard[0][2].callback_data).toBe("n:2026-12-16:0");
        expect(renderSlide(digest, "2026-12-16", 2)!.text).toContain("🔴 <b>1. Рейси</b>");
        expect(renderSlide({ ...digest, useful: null, bestOffer: null, news: [] }, "2026-12-16", 0)).toBeNull();
    });

    it("keeps a huge verbatim item under the Telegram limit without dropping its links", () => {
        const long = { ...digest, useful: null, bestOffer: null, news: [{ ...digest.news[0], summary: "<&>".repeat(5000) }] };
        const view = renderSlide(long, "2026-12-16", 0)!;
        expect(view.text.length).toBeLessThanOrEqual(4096);
        expect(view.text).toContain("https://t.me/gamma_ch/3");
        expect(view.text).toContain("…");
    });

    it("round-trips button data within Telegram's 64 bytes and rejects junk", () => {
        const data = callbackData("yes", "2026-12-16", 123);
        expect(Buffer.byteLength(data)).toBeLessThanOrEqual(64);
        expect(parseCallbackData(data)).toEqual({ op: "yes", day: "2026-12-16", index: 123 });
        expect(parseCallbackData("x:1")).toBeNull();
        expect(parseCallbackData(undefined)).toBeNull();
    });
});
