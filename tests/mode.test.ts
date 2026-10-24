import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { blobGet, blobPut } = vi.hoisted(() => ({ blobGet: vi.fn(), blobPut: vi.fn() }));
vi.mock("@vercel/blob", () => ({ get: blobGet, put: blobPut }));

const { speakMock, sendAudioMock, sendTextMock } = vi.hoisted(() => ({
    speakMock: vi.fn<(text: string) => Promise<{ mp3: Buffer; durationSec: number }>>(async () => ({ mp3: Buffer.from("mp3"), durationSec: 42 })),
    sendAudioMock: vi.fn<(chatId: string, mp3: Buffer, opts: unknown) => Promise<void>>(async () => undefined),
    sendTextMock: vi.fn<(chatId: string, html: string) => Promise<void>>(async () => undefined),
}));
vi.mock("../src/tts.js", () => ({ speak: speakMock }));
vi.mock("../src/telegram.js", () => ({ sendText: sendTextMock, sendAudioFile: sendAudioMock }));
vi.mock("../src/scrape.js", () => ({
    scrapeChannelsBetween: vi.fn(async () => [{ channel: "c", posts: [{ id: "m1", text: "Новина", date: new Date().toISOString(), links: [] }] }]),
}));
vi.mock("../src/digest.js", () => ({
    buildDigest: vi.fn(async () => ({
        headline: "ГОЛОВНЕ на сьогодні 24 жовтня",
        news: [{ importance: "critical", title: "Т", summary: "С", action: "", operators: [], links: [] }],
        useful: null,
        bestOffer: null,
        script: "ГОЛОВНЕ на сьогодні 24 жовтня. Т. С.",
    })),
}));
vi.mock("../src/store.js", () => ({ saveDigest: vi.fn(async () => undefined), digestDayKey: () => "2026-10-24" }));

import { defaultMode, getMode, modeLabel, parseMode, parseModeCommand, setMode } from "../src/prefs.js";
import { runDigest } from "../src/run.js";

function blobWith(mode: unknown) {
    return { statusCode: 200, stream: new Response(JSON.stringify({ mode })).body };
}

beforeEach(() => {
    blobGet.mockReset();
    blobPut.mockReset();
    speakMock.mockClear();
    sendAudioMock.mockClear();
    sendTextMock.mockClear();
    vi.stubEnv("TELEGRAM_CHAT_IDS", "10001,20002");
    vi.stubEnv("DIGEST_MODE", "voice");
});

afterEach(() => {
    vi.unstubAllEnvs();
});

describe("digest mode parsing", () => {
    it("accepts only voice and text", () => {
        expect(parseMode("voice")).toBe("voice");
        expect(parseMode("text")).toBe("text");
        expect(parseMode("audio")).toBeNull();
        expect(parseMode(undefined)).toBeNull();
    });

    it("falls back to voice for an unset or unknown DIGEST_MODE", () => {
        expect(defaultMode(undefined)).toBe("voice");
        expect(defaultMode(" TEXT ")).toBe("text");
        expect(defaultMode("loud")).toBe("voice");
    });

    it("reads bot commands with an optional bot name", () => {
        expect(parseModeCommand("/voice")).toEqual({ kind: "set", mode: "voice" });
        expect(parseModeCommand("/TEXT@asist_bot")).toEqual({ kind: "set", mode: "text" });
        expect(parseModeCommand("/mode")).toEqual({ kind: "show" });
        expect(parseModeCommand("/start")).toEqual({ kind: "show" });
        expect(parseModeCommand("1 2 5 19")).toBeNull();
        expect(parseModeCommand("/unknown")).toBeNull();
        expect(parseModeCommand(undefined)).toBeNull();
    });

    it("labels both modes", () => {
        expect(modeLabel("voice")).toContain("голосом");
        expect(modeLabel("text")).toContain("лише текстом");
    });
});

describe("stored mode", () => {
    it("reads a saved preference", async () => {
        blobGet.mockResolvedValue(blobWith("text"));
        await expect(getMode("10001")).resolves.toBe("text");
        expect(blobGet).toHaveBeenCalledWith("prefs/10001.json", { access: "private" });
    });

    it("uses DIGEST_MODE when nothing is saved, when the blob is unreadable and when the store errors", async () => {
        vi.stubEnv("DIGEST_MODE", "text");
        blobGet.mockResolvedValueOnce(null);
        await expect(getMode("10001")).resolves.toBe("text");
        blobGet.mockResolvedValueOnce(blobWith("shout"));
        await expect(getMode("10001")).resolves.toBe("text");
        blobGet.mockRejectedValueOnce(new Error("no blob store"));
        await expect(getMode("10001")).resolves.toBe("text");
    });

    it("persists the mode for one chat", async () => {
        await setMode("10001", "text");
        expect(blobPut).toHaveBeenCalledWith("prefs/10001.json", JSON.stringify({ mode: "text" }), {
            access: "private",
            contentType: "application/json",
            addRandomSuffix: false,
            allowOverwrite: true,
        });
    });
});

describe("runDigest honours the mode per recipient", () => {
    function prefsByChat(prefs: Record<string, string>) {
        blobGet.mockImplementation(async (pathname: string) => {
            const chatId = pathname.replace(/^prefs\//, "").replace(/\.json$/, "");
            return prefs[chatId] ? blobWith(prefs[chatId]) : null;
        });
    }

    it("speaks once and sends audio only to the voice-mode chat", async () => {
        prefsByChat({ "20002": "text" }); // 10001 falls back to DIGEST_MODE=voice
        const summary = await runDigest(24);

        expect(speakMock).toHaveBeenCalledTimes(1);
        expect(sendAudioMock).toHaveBeenCalledTimes(1);
        expect(sendAudioMock.mock.calls[0][0]).toBe("10001");
        expect(summary.audio.ok).toBe(true);
        expect(summary.deliveries.map((d) => [d.chatId, d.mode])).toEqual([
            ["10001", "voice"],
            ["20002", "text"],
        ]);
        // text digest goes to both, and both are told how to ask for the short post text
        expect(sendTextMock.mock.calls.map((c) => c[0])).toContain("20002");
        const prompts = sendTextMock.mock.calls.filter((call) => call[1].includes("Напишіть номери новин"));
        expect(prompts.map((call) => call[0]).sort()).toEqual(["10001", "20002"]);
    });

    it("never calls TTS when every recipient is in text mode", async () => {
        vi.stubEnv("DIGEST_MODE", "text");
        blobGet.mockResolvedValue(null);
        const summary = await runDigest(24);

        expect(speakMock).not.toHaveBeenCalled();
        expect(sendAudioMock).not.toHaveBeenCalled();
        expect(summary.audio).toMatchObject({ ok: false, skipped: expect.stringContaining("текстовому") });
        expect(summary.deliveries.every((d) => d.mode === "text" && d.ok)).toBe(true);
        // both chats still get the text digest
        expect(new Set(sendTextMock.mock.calls.map((c) => c[0]))).toEqual(new Set(["10001", "20002"]));
    });
});
