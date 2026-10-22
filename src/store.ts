import { get, put } from "@vercel/blob";
import type { DigestResult } from "./digest.js";

/**
 * Today's digest, kept so the voice reply can work on it later. One private JSON blob per Kyiv day.
 * Auth: the project's BLOB_STORE_ID plus the function's OIDC token (no read-write token needed).
 */

/** Kyiv calendar day as "YYYY-MM-DD", the key of the stored digest. */
export function digestDayKey(now: Date = new Date()): string {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Kyiv", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

function pathname(dayKey: string): string {
    return `digest/${dayKey}.json`;
}

export async function saveDigest(dayKey: string, digest: DigestResult): Promise<void> {
    await put(pathname(dayKey), JSON.stringify(digest), {
        access: "private",
        contentType: "application/json",
        addRandomSuffix: false,
        allowOverwrite: true,
    });
}

export async function loadDigest(dayKey: string): Promise<DigestResult | null> {
    const result = await get(pathname(dayKey), { access: "private" });
    if (!result || result.statusCode !== 200) return null;
    return JSON.parse(await new Response(result.stream).text()) as DigestResult;
}
