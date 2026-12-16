import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { scrapeBetween, buildDigestMock, saveDigestMock, speakMock, sendTextMock, webhookInfoMock } = vi.hoisted(() => ({
    webhookInfoMock: vi.fn(async () => ({ url: "https://asist.test/api/telegram", pending_update_count: 0, allowed_updates: ["message"] as string[] })),
    scrapeBetween: vi.fn(),
    buildDigestMock: vi.fn(),
    saveDigestMock: vi.fn(async () => undefined),
    speakMock: vi.fn(async () => ({ mp3: Buffer.from("mp3"), durationSec: 10 })),
    sendTextMock: vi.fn<(chatId: string, html: string) => Promise<void>>(async () => undefined),
}));

vi.mock("../src/scrape.js", () => ({ scrapeChannelsBetween: scrapeBetween }));
vi.mock("../src/sites.js", () => ({ DEFAULT_SITES: ["https://example.com"], scrapeSitesBetween: vi.fn(async () => []) }));
vi.mock("../src/digest.js", () => ({ buildDigest: buildDigestMock }));
vi.mock("../src/store.js", () => ({ saveDigest: saveDigestMock, digestDayKey: () => "2026-10-24" }));
vi.mock("../src/tts.js", () => ({ speak: speakMock }));
vi.mock("../src/telegram.js", () => ({ sendText: sendTextMock, sendAudioFile: vi.fn(async () => undefined), getWebhookInfo: webhookInfoMock }));

const { runDigest } = await import("../src/run.js");
const { kyivDayLabel, kyivDayWindow, kyivMidnight } = await import("../src/day-window.js");

const H = 3_600_000;

beforeEach(() => {
    scrapeBetween.mockReset();
    buildDigestMock.mockReset();
    saveDigestMock.mockClear();
    speakMock.mockClear();
    sendTextMock.mockClear();
    vi.stubEnv("TELEGRAM_CHAT_IDS", "10001");
    scrapeBetween.mockResolvedValue([{ channel: "c", posts: [{ id: "c/1", channel: "c", date: "2026-10-23T08:00:00.000Z", text: "Новина", links: [], hasMedia: false }] }]);
    buildDigestMock.mockResolvedValue({
        headline: "ГОЛОВНЕ за 23 жовтня",
        news: [{ importance: "critical", title: "Т", summary: "С", action: "", operators: [], links: [] }],
        useful: null,
        bestOffer: null,
        script: "ГОЛОВНЕ за 23 жовтня. Т. С.",
    });
});

afterEach(() => {
    vi.unstubAllEnvs();
});

describe("Kyiv day windows", () => {
    it("starts a summer-time day at 21:00Z the evening before", () => {
        const window = kyivDayWindow("2026-10-23");
        expect(window).not.toBeNull();
        expect(new Date(window!.sinceMs).toISOString()).toBe("2026-10-22T21:00:00.000Z");
        expect(new Date(window!.untilMs).toISOString()).toBe("2026-10-23T21:00:00.000Z");
        expect(window!.untilMs - window!.sinceMs).toBe(24 * H);
    });

    it("gives the clock-change day 25 hours", () => {
        const window = kyivDayWindow("2026-10-25");
        expect(new Date(window!.sinceMs).toISOString()).toBe("2026-10-24T21:00:00.000Z");
        expect(new Date(window!.untilMs).toISOString()).toBe("2026-10-25T22:00:00.000Z");
        expect(window!.untilMs - window!.sinceMs).toBe(25 * H);
    });

    it("uses the winter offset from November on", () => {
        const window = kyivDayWindow("2026-12-01");
        expect(new Date(window!.sinceMs).toISOString()).toBe("2026-11-30T22:00:00.000Z");
        expect(new Date(window!.untilMs).toISOString()).toBe("2026-12-01T22:00:00.000Z");
        expect(window!.untilMs - window!.sinceMs).toBe(24 * H);
    });

    it("rejects labels that are not real dates", () => {
        expect(kyivDayWindow("2026-2-3")).toBeNull();
        expect(kyivDayWindow("2026-13-01")).toBeNull();
        expect(kyivDayWindow("2026-02-31")).toBeNull();
        expect(kyivDayWindow("yesterday")).toBeNull();
        expect(kyivMidnight("2026-10-23")).toBe(Date.parse("2026-10-22T21:00:00Z"));
    });

    it("labels a day in Ukrainian", () => {
        expect(kyivDayLabel("2026-10-23")).toBe("23 жовтня");
    });
});

describe("digest delivery with carousel buttons", () => {
    it("sends one message with Back / Yes / Next once the webhook receives button presses", async () => {
        webhookInfoMock.mockResolvedValueOnce({ url: "https://asist.test/api/telegram", pending_update_count: 0, allowed_updates: ["message", "callback_query"] });
        await runDigest(24, { dayKey: "2026-10-23" });
        const [chatId, text, keyboard] = sendTextMock.mock.calls[0] as unknown as [string, string, Array<Array<{ text: string; callback_data: string }>>];
        expect(chatId).toBe("10001");
        expect(text).toContain("1 / 1");
        expect(keyboard[0].map((b) => b.callback_data)).toEqual(["n:2026-10-23:0", "y:2026-10-23:0", "n:2026-10-23:0"]);
        expect(sendTextMock.mock.calls[1][1]).toContain("Найважливіше");
    });

    it("falls back to the full text list while the webhook ignores button presses", async () => {
        await runDigest(24, { dayKey: "2026-10-23" });
        expect(sendTextMock.mock.calls[0]).toHaveLength(2);
        expect(sendTextMock.mock.calls[0][1]).toContain("1. Т");
    });
});

describe("runDigest for an explicit past day", () => {
    it("scrapes the day's window, labels the digest with that day and stores it under the day key", async () => {
        const window = kyivDayWindow("2026-10-23")!;
        const summary = await runDigest(24, {
            untilMs: window.untilMs,
            dateLabel: "23 жовтня",
            windowLabel: "за 23 жовтня",
            dayKey: "2026-10-23",
        });

        expect(scrapeBetween).toHaveBeenCalledWith(expect.any(Array), window.sinceMs, window.untilMs);
        expect(buildDigestMock).toHaveBeenCalledWith(expect.any(Array), 24, "за 23 жовтня", "23 жовтня");
        expect(saveDigestMock).toHaveBeenCalledWith("2026-10-23", expect.objectContaining({ headline: "ГОЛОВНЕ за 23 жовтня" }));
        expect(speakMock).not.toHaveBeenCalled();
        expect(summary.audio).toEqual({ ok: false, disabled: true });
        expect(summary.newsCount).toBe(1);
    });

    it("skips speech unless DIGEST_AUDIO is enabled, then speaks once", async () => {
        vi.stubEnv("DIGEST_AUDIO", "on");
        const summary = await runDigest(24, { dayKey: "2026-10-23" });
        expect(speakMock).toHaveBeenCalledTimes(1);
        expect(summary.audio).toEqual({ ok: true, durationSec: 10 });
        expect(summary.newsCount).toBe(1);
    });

    it("says so when the chosen day has no posts", async () => {
        scrapeBetween.mockResolvedValue([{ channel: "c", posts: [] }]);
        await expect(runDigest(24, { untilMs: Date.parse("2026-10-23T21:00:00Z"), dateLabel: "23 жовтня" })).rejects.toThrow("За 23 жовтня у каналах немає постів");
    });
});
