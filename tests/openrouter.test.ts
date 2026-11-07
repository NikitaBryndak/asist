import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { chatJson, extractJson, openRouterModel, providerSort, OpenRouterTruncatedError } from "../src/openrouter.js";
import { QuotaExhaustedError } from "../src/quota.js";
import { formatQuotaAlert } from "../src/format.js";
import { buildDigest, type DigestInputPost } from "../src/digest.js";

const fetchMock = vi.fn();

function answer(content: string) {
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
}

function errorAnswer(status: number, message: string) {
    return new Response(JSON.stringify({ error: { message, code: status } }), { status });
}

function lengthAnswer(content: string) {
    return new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: "length" }] }), { status: 200 });
}

const post = (): DigestInputPost => ({
    id: "chan/1",
    channel: "chan",
    date: "2026-10-23T08:00:00.000Z",
    text: "Новий рейс Київ — Варшава з 1 листопада",
    links: ["https://example.com/flight"],
    hasMedia: false,
    label: "chan",
});

beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("OPENROUTER_API_KEY", "test-key");
    vi.stubEnv("OPENROUTER_MODEL", "");
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
});

describe("extractJson", () => {
    it("accepts plain JSON, fenced JSON and JSON wrapped in prose", () => {
        expect(extractJson('{"a":1}')).toEqual({ a: 1 });
        expect(extractJson('```json\n{"a":2}\n```')).toEqual({ a: 2 });
        expect(extractJson('Ось результат: {"a":3} — готово.')).toEqual({ a: 3 });
    });

    it("throws when the answer has no JSON object", () => {
        expect(() => extractJson("не JSON")).toThrow("not JSON");
    });
});

describe("chatJson", () => {
    it("posts an OpenAI-compatible request with the key, default model and JSON mode", async () => {
        fetchMock.mockResolvedValue(answer('{"ok":true}'));
        await expect(chatJson({ system: "sys", user: "usr", service: "digest" })).resolves.toEqual({ ok: true });

        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe("https://openrouter.ai/api/v1/chat/completions");
        expect(init.headers.authorization).toBe("Bearer test-key");
        const body = JSON.parse(init.body);
        expect(body.model).toBe("deepseek/deepseek-v4-flash-0731");
        expect(body.response_format).toEqual({ type: "json_object" });
        expect(body.max_tokens).toBe(16384);
        expect(body.provider).toEqual({ sort: "price", require_parameters: true });
        expect(body.reasoning).toEqual({ enabled: false });
        expect(body.messages).toEqual([{ role: "system", content: "sys" }, { role: "user", content: "usr" }]);
    });

    it("honours OPENROUTER_MODEL and omits the system message when there is none", async () => {
        vi.stubEnv("OPENROUTER_MODEL", "openai/gpt-4.1-mini");
        fetchMock.mockResolvedValue(answer('{"ok":1}'));
        await chatJson({ user: "usr", service: "reply" });
        const body = JSON.parse(fetchMock.mock.calls[0][1].body);
        expect(body.model).toBe("openai/gpt-4.1-mini");
        expect(body.messages).toEqual([{ role: "user", content: "usr" }]);
    });

    it("reports depleted credits as a daily quota error after a single call", async () => {
        fetchMock.mockResolvedValue(errorAnswer(402, "Insufficient credits"));
        const failure = chatJson({ user: "usr", service: "digest" });
        await expect(failure).rejects.toBeInstanceOf(QuotaExhaustedError);
        await expect(failure).rejects.toMatchObject({ provider: "openrouter", service: "digest", daily: true });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(formatQuotaAlert((await failure.catch((e) => e)) as QuotaExhaustedError)).toContain("https://openrouter.ai/credits");
    });

    it("retries a rate limit and a server error instead of failing", async () => {
        fetchMock
            .mockResolvedValueOnce(errorAnswer(429, "Rate limit exceeded"))
            .mockResolvedValueOnce(new Response("upstream", { status: 502 }))
            .mockResolvedValueOnce(answer('{"ok":true}'));
        await expect(chatJson({ user: "usr", service: "digest", attempts: 3, retryBaseMs: 1 })).resolves.toEqual({ ok: true });
        expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it("does not retry a rejected key", async () => {
        fetchMock.mockResolvedValue(errorAnswer(401, "No auth credentials found"));
        await expect(chatJson({ user: "usr", service: "digest", retryBaseMs: 1 })).rejects.toThrow("HTTP 401");
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("fails clearly when the key is missing", async () => {
        vi.stubEnv("OPENROUTER_API_KEY", "");
        await expect(chatJson({ user: "usr", service: "digest" })).rejects.toThrow("OPENROUTER_API_KEY is not configured");
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("does not retry a truncated answer as the same prompt would truncate again", async () => {
        fetchMock.mockResolvedValue(lengthAnswer('{ "news": [ { "id": "n1", "importance": "critical", "title": "Мальта підвищує т'));
        await expect(chatJson({ user: "usr", service: "digest", retryBaseMs: 1 })).rejects.toBeInstanceOf(OpenRouterTruncatedError);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("defaults the model and lets the environment override it", () => {
        expect(openRouterModel(undefined)).toBe("deepseek/deepseek-v4-flash-0731");
        expect(openRouterModel("anthropic/claude-sonnet-4")).toBe("anthropic/claude-sonnet-4");
    });

    it("lets one call pick its own model without touching the environment", async () => {
        fetchMock.mockResolvedValue(answer('{"ok":true}'));
        await chatJson({ user: "usr", service: "digest", model: "deepseek/deepseek-v3.2" });
        expect(JSON.parse(fetchMock.mock.calls[0][1].body).model).toBe("deepseek/deepseek-v3.2");
    });

    it("rates providers by price unless told otherwise", () => {
        expect(providerSort(undefined)).toBe("price");
        expect(providerSort("Latency")).toBe("latency");
        expect(providerSort("throughput")).toBe("throughput");
        expect(providerSort("nonsense")).toBe("price");
    });
});

describe("digest through OpenRouter", () => {
    it("sends the posts and builds the digest with resolved links", async () => {
        fetchMock.mockResolvedValue(
            answer(
                JSON.stringify({
                    news: [{ importance: "critical", title: "Рейс", summary: "З 1 листопада", action: "Повідомити клієнтів", sources: ["m1"] }],
                    useful: null,
                    bestOffer: null,
                    closing: "Підписуйтесь.",
                }),
            ),
        );
        const digest = await buildDigest([post()], 24, "за 23 жовтня", "23 жовтня");

        const body = JSON.parse(fetchMock.mock.calls[0][1].body);
        expect(body.messages[1].content).toContain("Новий рейс Київ — Варшава");
        expect(body.messages[1].content).toContain("за 23 жовтня");
        expect(digest.headline).toBe("ГОЛОВНЕ на сьогодні 23 жовтня");
        expect(digest.news).toHaveLength(1);
        expect(digest.news[0].links.map((link) => link.url)).toEqual(["https://t.me/chan/1", "https://example.com/flight"]);
        expect(digest.script).toContain("Рейс");
    });

    it("retries a busy day with the newest posts only when the answer is truncated", async () => {
        const newer = { ...post(), id: "chan/2", date: "2026-10-23T09:00:00.000Z", text: "Гарячий тур у Єгипет" };
        fetchMock
            .mockResolvedValueOnce(lengthAnswer('{ "news": [ { "id": "n1", "importance": "critical", "title": "Мальта підвищує т'))
            .mockResolvedValueOnce(
                answer(
                    JSON.stringify({
                        news: [{ importance: "critical", title: "Туры", summary: "Єгипет від 9 000 грн", action: "Підготувати добірку", sources: ["m1"] }],
                        useful: null,
                        bestOffer: null,
                        closing: "Підписуйтесь.",
                    }),
                ),
            );
        const digest = await buildDigest([post(), newer], 24, "за 23 жовтня", "23 жовтня");

        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(digest.news).toHaveLength(1);
        const retryBody = JSON.parse(fetchMock.mock.calls[1][1].body);
        expect(retryBody.messages[1].content).toContain("Гарячий тур у Єгипет");
        expect(retryBody.messages[1].content).not.toContain("Новий рейс Київ — Варшава");
    });
});
