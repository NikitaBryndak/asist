import { describe, it, expect, vi, beforeEach } from "vitest";

const { blobGet, blobPut } = vi.hoisted(() => ({ blobGet: vi.fn(), blobPut: vi.fn() }));
vi.mock("@vercel/blob", () => ({ get: blobGet, put: blobPut }));

const { digestDayKey, loadLatestDigest, saveDigest } = await import("../src/store.js");

const digest = { headline: "ГОЛОВНЕ", news: [], useful: null, bestOffer: null, script: "…" };

function blobWith(value: unknown) {
    return { statusCode: 200, stream: new Response(JSON.stringify(value)).body };
}

beforeEach(() => {
    blobGet.mockReset();
    blobPut.mockReset();
    blobPut.mockResolvedValue({});
});

describe("digest storage", () => {
    it("writes the day blob and the latest pointer with the same payload", async () => {
        await saveDigest("2026-10-23", digest as never);
        const paths = blobPut.mock.calls.map((call) => call[0]);
        expect(paths).toEqual(["digest/2026-10-23.json", "digest/latest.json"]);
        expect(blobPut.mock.calls[0][1]).toBe(blobPut.mock.calls[1][1]);
        expect(blobPut.mock.calls[0][2]).toMatchObject({ access: "private", addRandomSuffix: false, allowOverwrite: true });
    });

    it("answers from the latest digest, so a rebuilt past day stays queryable", async () => {
        blobGet.mockResolvedValue(blobWith(digest));
        await expect(loadLatestDigest()).resolves.toMatchObject({ headline: "ГОЛОВНЕ" });
        expect(blobGet.mock.calls[0][0]).toBe("digest/latest.json");
    });

    it("falls back to today's blob when the latest pointer is missing", async () => {
        blobGet.mockResolvedValueOnce(null).mockResolvedValueOnce(blobWith(digest));
        await expect(loadLatestDigest()).resolves.toMatchObject({ headline: "ГОЛОВНЕ" });
        expect(blobGet.mock.calls[1][0]).toBe(`digest/${digestDayKey()}.json`);
    });
});
