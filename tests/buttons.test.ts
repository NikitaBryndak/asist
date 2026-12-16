import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const m = vi.hoisted(() => ({
    sendText: vi.fn(async () => undefined),
    editText: vi.fn(async () => undefined),
    answerCallback: vi.fn(async () => undefined),
    loadDigest: vi.fn(),
    insertClick: vi.fn(),
    attachOriginal: vi.fn(async () => null),
    pending: [] as Promise<unknown>[],
}));

vi.mock("@vercel/functions", () => ({ waitUntil: (promise: Promise<unknown>) => { m.pending.push(promise); } }));
vi.mock("../src/telegram.js", () => ({ sendText: m.sendText, editText: m.editText, answerCallback: m.answerCallback }));
vi.mock("../src/store.js", () => ({ loadDigest: m.loadDigest, loadLatestDigest: vi.fn() }));
vi.mock("../src/db.js", () => ({ insertClick: m.insertClick }));
vi.mock("../src/yes.js", () => ({ attachOriginal: m.attachOriginal }));

const { POST } = await import("../api/telegram.js");

const SECRET = "webhook-secret";
const digest = {
    headline: "ГОЛОВНЕ",
    script: "",
    useful: null,
    bestOffer: null,
    news: [1, 2, 3].map((n) => ({ importance: "regular", title: `T${n}`, summary: `S${n}`, action: "", operators: [], links: [{ label: "ch", url: `https://t.me/news_ch/${n}` }], sourceIds: [`news_ch/${n}`] })),
};

async function press(data: string, chatId = 10001) {
    const update = {
        update_id: 1,
        callback_query: { id: "cb1", data, from: { id: 555, first_name: "Olena", username: "olena" }, message: { message_id: 77, chat: { id: chatId, type: "private" } } },
    };
    const response = await POST(
        new Request("https://asist.test/api/telegram", {
            method: "POST",
            headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": SECRET },
            body: JSON.stringify(update),
        }),
    );
    await Promise.all(m.pending.splice(0));
    return response;
}

beforeEach(() => {
    for (const fn of [m.sendText, m.editText, m.answerCallback, m.loadDigest, m.insertClick, m.attachOriginal]) fn.mockClear();
    m.loadDigest.mockResolvedValue(digest);
    vi.stubEnv("TELEGRAM_CHAT_IDS", "10001");
    vi.stubEnv("TELEGRAM_WEBHOOK_SECRET", SECRET);
});

afterEach(() => vi.unstubAllEnvs());

describe("carousel buttons", () => {
    it("Next edits the same message to the requested slide of that day's digest", async () => {
        await press("n:2026-12-16:1");
        expect(m.loadDigest).toHaveBeenCalledWith("2026-12-16");
        const call = m.editText.mock.calls[0] as unknown as [string, number, string, Array<Array<{ callback_data: string }>>];
        expect([call[0], call[1]]).toEqual(["10001", 77]);
        expect(call[2]).toContain("2. T2");
        expect(call[3][0].map((b) => b.callback_data)).toEqual(["n:2026-12-16:0", "y:2026-12-16:1", "n:2026-12-16:2"]);
        expect(m.answerCallback).toHaveBeenCalledWith("cb1");
        expect(m.insertClick).not.toHaveBeenCalled();
    });

    it("Yes saves the current item with its summary, then fetches the original post text", async () => {
        m.insertClick.mockResolvedValue({ id: 9, created: true });
        await press("y:2026-12-16:2");
        expect(m.insertClick).toHaveBeenCalledWith(
            expect.objectContaining({ digestDay: "2026-12-16", itemKey: "news:3", chatId: "10001", userId: "555", userName: "Olena (@olena)", summary: "S3", sourceIds: ["news_ch/3"] }),
        );
        expect(m.answerCallback).toHaveBeenCalledWith("cb1", "✅ Збережено");
        expect(m.attachOriginal).toHaveBeenCalledWith(9, ["news_ch/3"]);
        expect(m.editText).not.toHaveBeenCalled();
    });

    it("a second Yes on the same item changes nothing", async () => {
        m.insertClick.mockResolvedValue({ id: 9, created: false });
        await press("y:2026-12-16:2");
        expect(m.answerCallback).toHaveBeenCalledWith("cb1", "Вже збережено раніше");
        expect(m.attachOriginal).not.toHaveBeenCalled();
    });

    it("tells the person when saving fails, and ignores chats outside TELEGRAM_CHAT_IDS", async () => {
        m.insertClick.mockRejectedValue(new Error("DATABASE_URL is not configured"));
        await press("y:2026-12-16:0");
        expect(m.answerCallback).toHaveBeenCalledWith("cb1", "Не вдалося зберегти, спробуйте ще раз.");

        m.answerCallback.mockClear();
        await press("n:2026-12-16:1", 999999);
        expect(m.loadDigest).toHaveBeenCalledTimes(1);
        expect(m.answerCallback).not.toHaveBeenCalled();
    });

    it("answers presses on a digest that is no longer stored", async () => {
        m.loadDigest.mockResolvedValue(null);
        await press("n:2026-01-01:1");
        expect(m.answerCallback).toHaveBeenCalledWith("cb1", "Цей дайджест більше не доступний.");
    });
});
