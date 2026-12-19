import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const db = vi.hoisted(() => ({
    listClicks: vi.fn(async () => [{ id: 4 }, { id: 7 }]),
    getClick: vi.fn(),
    updateClick: vi.fn(async (id: number, fields: object) => ({ id, ...fields })),
    deleteClick: vi.fn(async () => true),
    attachOriginal: vi.fn(async (id: number) => ({ id, original_status: "ok" })),
}));
vi.mock("../src/db.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/db.js")>()), ...db }));
vi.mock("../src/yes.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/yes.js")>()), attachOriginal: db.attachOriginal }));

const api = await import("../api/clicks.js");

const TOKEN = "hermes-token";
const call = (method: "GET" | "POST" | "PATCH" | "DELETE", query: string, body?: unknown, token = TOKEN) =>
    api[method](new Request(`https://asist.test/api/clicks${query}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined }));

beforeEach(() => vi.stubEnv("HERMES_API_TOKEN", TOKEN));
afterEach(() => vi.unstubAllEnvs());

describe("Hermes clicks API", () => {
    it("rejects a wrong token and an unset token", async () => {
        expect((await call("GET", "", undefined, "wrong")).status).toBe(401);
        vi.stubEnv("HERMES_API_TOKEN", "");
        expect((await call("GET", "")).status).toBe(401);
    });

    it("lists incrementally after an id and reports the cursor", async () => {
        const response = await call("GET", "?after_id=3&limit=2&day=2026-12-16");
        expect(await response.json()).toEqual({ items: [{ id: 4 }, { id: 7 }], next_after_id: 7 });
        expect(db.listClicks).toHaveBeenCalledWith({ afterId: 3, limit: 2, day: "2026-12-16" });
        expect((await call("GET", "?day=yesterday")).status).toBe(400);
    });

    it.each([true, false])("updates processed to the boolean %s", async (processed) => {
        const response = await call("PATCH", "?id=4", { processed });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ id: 4, processed });
        expect(db.updateClick).toHaveBeenLastCalledWith(4, { processed });
    });

    it.each(["false", null, 1])("rejects non-boolean processed values such as %j", async (processed) => {
        db.updateClick.mockClear();
        const response = await call("PATCH", "?id=4", { processed });
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ message: "processed must be a boolean" });
        expect(db.updateClick).not.toHaveBeenCalled();
    });

    it("edits only editable fields, deletes and refetches", async () => {
        expect((await call("PATCH", "?id=4", { note: "для Instagram", summary: "Новий текст" })).status).toBe(200);
        expect(db.updateClick).toHaveBeenCalledWith(4, { note: "для Instagram", summary: "Новий текст" });
        expect((await call("PATCH", "?id=4", { user_id: "1" })).status).toBe(400);
        expect((await call("DELETE", "?id=4")).status).toBe(200);
        db.getClick.mockResolvedValue({ id: 4, source_ids: ["news_ch/3"] });
        expect(await (await call("POST", "?id=4&action=refetch")).json()).toEqual({ id: 4, original_status: "ok" });
        expect(db.attachOriginal).toHaveBeenCalledWith(4, ["news_ch/3"]);
    });
});
