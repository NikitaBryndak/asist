import { describe, it, expect } from "vitest";
import { normalizeChannelUsername, parseChannelPage } from "../src/scrape.js";
import { buildPrompt, parseDigest, type DigestInputPost } from "../src/digest.js";
import { formatLinksMessages } from "../src/format.js";
import { chunkText, pcmToMp3 } from "../src/tts.js";
import { resolveChannels, DEFAULT_CHANNELS } from "../src/channels.js";
import { resolveRecipients } from "../src/recipients.js";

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
                headline: "H",
                spokenScript: "S",
                news: [
                    { importance: "important", title: "Minor", summary: "s", sources: ["m2"] },
                    { importance: "critical", title: "Major", summary: "s", sources: ["m1", "m2", "m99"] },
                    { importance: "critical", title: "", summary: "dropped", sources: ["m1"] },
                ],
            },
            byId,
        );
        expect(digest.news.map((n) => n.title)).toEqual(["Major", "Minor"]); // critical first, empty title dropped
        expect(digest.news[0].operators).toEqual(["Alpha", "Beta"]);
        expect(digest.news[0].links).toEqual([
            { label: "Alpha", url: "https://t.me/a_channel/1" },
            { label: "Beta", url: "https://t.me/b_channel/2" },
            { label: "a.example", url: "https://a.example/news" }, // t.me link inside a post is not duplicated as "external"
        ]);
    });
});

describe("Telegram formatting", () => {
    it("escapes HTML in titles and attribute values", () => {
        const [message] = formatLinksMessages({
            headline: "H",
            script: "",
            news: [{ importance: "critical", title: "A <b> & B", summary: "x", action: "", operators: [], links: [{ label: "L<", url: 'https://e.com/?a="1"&b=2' }] }],
        });
        expect(message).toContain("A &lt;b&gt; &amp; B");
        expect(message).toContain('href="https://e.com/?a=&quot;1&quot;&amp;b=2"');
    });

    it("splits long digests into messages under the Telegram limit and keeps every item", () => {
        const item = (i: number) => ({ importance: "important" as const, title: `T${i}`, summary: "x".repeat(900), action: "", operators: [], links: [] });
        const messages = formatLinksMessages({ headline: "H", script: "", news: Array.from({ length: 10 }, (_, i) => item(i)) });
        expect(messages.length).toBeGreaterThan(1);
        expect(messages.every((m) => m.length <= 4096)).toBe(true);
        expect(messages.join("")).toContain("T9");
    });

    it("says so when there is no news", () => {
        expect(formatLinksMessages({ headline: "H", script: "", news: [] })[0]).toContain("немає");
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
