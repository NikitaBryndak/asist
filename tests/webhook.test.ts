import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { setModeMock, getModeMock, sendTextMock, makeTeleprompterMock, loadDigestMock, pending } = vi.hoisted(() => ({
    setModeMock: vi.fn<(chatId: string, mode: string) => Promise<void>>(async () => undefined),
    getModeMock: vi.fn<(chatId: string) => Promise<string>>(async () => "text"),
    sendTextMock: vi.fn<(chatId: string, html: string) => Promise<void>>(async () => undefined),
    makeTeleprompterMock: vi.fn<(item: unknown) => Promise<string>>(async () => "Текст для телесуфлера."),
    loadDigestMock: vi.fn(),
    pending: [] as Promise<unknown>[],
}));

vi.mock("@vercel/functions", () => ({ waitUntil: (promise: Promise<unknown>) => { pending.push(promise); } }));
vi.mock("../src/telegram.js", () => ({ sendText: sendTextMock, sendAudioFile: vi.fn(async () => undefined) }));
vi.mock("../src/store.js", () => ({ loadDigest: loadDigestMock, digestDayKey: () => "2026-10-24" }));
vi.mock("../src/voice.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../src/voice.js")>();
    return { ...actual, makeTeleprompter: makeTeleprompterMock };
});
vi.mock("../src/prefs.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../src/prefs.js")>();
    return { ...actual, setMode: setModeMock, getMode: getModeMock };
});

const { POST } = await import("../api/telegram.js");

const SECRET = "webhook-secret";

function message(body: Record<string, unknown>) {
    return new Request("https://asist.test/api/telegram", {
        method: "POST",
        headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": SECRET },
        body: JSON.stringify({ update_id: 1, message: { chat: { id: 10001, type: "private" }, ...body } }),
    });
}

async function send(body: Record<string, unknown>) {
    const response = await POST(message(body));
    await Promise.all(pending.splice(0));
    return response;
}

beforeEach(() => {
    setModeMock.mockClear();
    getModeMock.mockClear();
    sendTextMock.mockClear();
    makeTeleprompterMock.mockClear();
    loadDigestMock.mockReset();
    pending.length = 0;
    vi.stubEnv("TELEGRAM_CHAT_IDS", "10001");
    vi.stubEnv("TELEGRAM_WEBHOOK_SECRET", SECRET);
    loadDigestMock.mockResolvedValue({
        headline: "ГОЛОВНЕ",
        news: [1, 2, 3, 4, 5, 6].map((n) => ({ importance: "regular", title: `T${n}`, summary: `S${n}`, action: "", operators: [], links: [] })),
        useful: null,
        bestOffer: null,
        script: "…",
    });
});

afterEach(() => {
    vi.unstubAllEnvs();
});

describe("telegram webhook", () => {
    it("switches to text mode on /text and confirms it", async () => {
        await send({ text: "/text@asist_bot" });
        expect(setModeMock).toHaveBeenCalledWith("10001", "text");
        expect(sendTextMock.mock.calls[0][1]).toContain("лише текстом");
    });

    it("switches to voice mode on /voice", async () => {
        await send({ text: "/voice" });
        expect(setModeMock).toHaveBeenCalledWith("10001", "voice");
        expect(sendTextMock.mock.calls[0][1]).toContain("голосом");
    });

    it("reports the current mode on /mode and /start", async () => {
        getModeMock.mockResolvedValueOnce("text");
        await send({ text: "/mode" });
        expect(sendTextMock.mock.calls[0][1]).toContain("/voice");
        expect(setModeMock).not.toHaveBeenCalled();

        getModeMock.mockResolvedValueOnce("voice");
        await send({ text: "/start" });
        expect(sendTextMock.mock.calls[1][1]).toContain("голосом");
    });

    it("serves typed numbers and ignores voice notes", async () => {
        await send({ text: "1 5 9" });
        expect(makeTeleprompterMock).toHaveBeenCalledTimes(2);
        expect(sendTextMock.mock.calls[0][1]).toContain("Немає в дайджесті: 9");

        sendTextMock.mockClear();
        await send({ voice: { file_id: "f", duration: 3 } });
        expect(makeTeleprompterMock).toHaveBeenCalledTimes(2);
        expect(sendTextMock.mock.calls[0][1]).toContain("Голосові повідомлення я не обробляю");
    });

    it("rejects a request without the webhook secret", async () => {
        const response = await POST(new Request("https://asist.test/api/telegram", { method: "POST", body: "{}" }));
        expect(response.status).toBe(401);
    });
});
