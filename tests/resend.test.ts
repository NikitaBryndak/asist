import { describe, it, expect, vi, beforeEach } from "vitest";

const { sendTextMock, loadDigestMock, webhookMock } = vi.hoisted(() => ({
    sendTextMock: vi.fn<(chatId: string, html: string, keyboard?: unknown) => Promise<void>>(async () => undefined),
    loadDigestMock: vi.fn(),
    webhookMock: vi.fn<() => Promise<boolean>>(async () => true),
}));

vi.mock("../src/telegram.js", () => ({ sendText: sendTextMock }));
vi.mock("../src/store.js", () => ({ loadDigest: loadDigestMock, digestDayKey: () => "2026-12-17" }));
vi.mock("../src/run.js", () => ({ buttonsReachWebhook: webhookMock }));

const { POST, GET } = await import("../api/resend.js");

const TOKEN = "hermes-token";

function call(query = "", opts: { auth?: string | null; method?: string } = {}) {
    const headers: Record<string, string> = {};
    const auth = opts.auth === undefined ? `Bearer ${TOKEN}` : opts.auth;
    if (auth) headers.authorization = auth;
    const handler = opts.method === "GET" ? GET : POST;
    return handler(new Request(`https://asist.test/api/resend${query}`, { method: opts.method ?? "POST", headers }));
}

beforeEach(() => {
    sendTextMock.mockReset().mockResolvedValue(undefined);
    loadDigestMock.mockReset().mockResolvedValue({
        headline: "ГОЛОВНЕ",
        news: [1, 2, 3].map((n) => ({ importance: "regular", title: `T${n}`, summary: `S${n}`, action: "", operators: [], links: [] })),
        useful: null,
        bestOffer: null,
        script: "…",
    });
    webhookMock.mockReset().mockResolvedValue(true);
    vi.stubEnv("HERMES_API_TOKEN", TOKEN);
    vi.stubEnv("TELEGRAM_CHAT_IDS", "10001, 10002");
    vi.stubEnv("TELEGRAM_CHAT_ID", "");
});

describe("POST /api/resend", () => {
    it("rejects a missing or wrong token without sending anything", async () => {
        expect((await call("", { auth: null })).status).toBe(401);
        expect((await call("", { auth: "Bearer nope" })).status).toBe(401);
        expect(sendTextMock).not.toHaveBeenCalled();
    });

    it("answers 401 when HERMES_API_TOKEN is not configured", async () => {
        vi.stubEnv("HERMES_API_TOKEN", "");
        expect((await call()).status).toBe(401);
    });

    it("only accepts POST", async () => {
        expect((await call("", { method: "GET" })).status).toBe(405);
    });

    it("sends the button message to the owner only by default", async () => {
        const response = await call();
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ ok: true, day: "2026-12-17", slides: 3, deliveries: [{ chatId: "10001", ok: true }] });
        expect(sendTextMock).toHaveBeenCalledTimes(2); // slide + number prompt
        expect(sendTextMock.mock.calls[0][0]).toBe("10001");
        expect(sendTextMock.mock.calls[0][2]).toBeTruthy(); // keyboard attached
        expect(loadDigestMock).toHaveBeenCalledWith("2026-12-17");
    });

    it("sends to everyone only when to=all is given", async () => {
        const body = (await (await call("?to=all")).json()) as { deliveries: unknown[] };
        expect(body.deliveries).toHaveLength(2);
        expect(sendTextMock.mock.calls.map((c) => c[0])).toEqual(["10001", "10001", "10002", "10002"]);
    });

    it("accepts a configured chat id and rejects an unknown one", async () => {
        expect((await call("?to=10002")).status).toBe(200);
        expect(sendTextMock.mock.calls[0][0]).toBe("10002");
        sendTextMock.mockClear();
        expect((await call("?to=99999")).status).toBe(400);
        expect(sendTextMock).not.toHaveBeenCalled();
    });

    it("uses ?day= and validates its format", async () => {
        await call("?day=2026-12-16");
        expect(loadDigestMock).toHaveBeenCalledWith("2026-12-16");
        expect((await call("?day=yesterday")).status).toBe(400);
    });

    it("answers 404 when no digest is stored for the day", async () => {
        loadDigestMock.mockResolvedValue(null);
        expect((await call()).status).toBe(404);
        expect(sendTextMock).not.toHaveBeenCalled();
    });

    it("answers 409 when buttons would not work (webhook not set up)", async () => {
        webhookMock.mockResolvedValue(false);
        expect((await call()).status).toBe(409);
        expect(sendTextMock).not.toHaveBeenCalled();
    });

    it("reports a failed delivery as 502 with the error", async () => {
        sendTextMock.mockRejectedValue(new Error("chat not found"));
        const response = await call();
        expect(response.status).toBe(502);
        expect(await response.json()).toMatchObject({ ok: false, deliveries: [{ chatId: "10001", ok: false, error: "chat not found" }] });
    });
});
