import { get, put } from "@vercel/blob";
import type { DigestResult } from "./digest.js";

/**
 * Digests, kept so a typed news number can be answered later. One private JSON blob per Kyiv day plus
 * `digest/latest.json`, which always holds the newest delivered digest (a backfilled past day included).
 * Auth: the project's BLOB_STORE_ID plus the function's OIDC token (no read-write token needed).
 */

/** Kyiv calendar day as "YYYY-MM-DD", the key of the stored digest. */
export function digestDayKey(now: Date = new Date()): string {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Kyiv", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

const LATEST = "digest/latest.json";

function pathname(dayKey: string): string {
    return `digest/${dayKey}.json`;
}

async function readDigest(path: string): Promise<DigestResult | null> {
    const result = await get(path, { access: "private" });
    if (!result || result.statusCode !== 200) return null;
    return JSON.parse(await new Response(result.stream).text()) as DigestResult;
}

export async function saveDigest(dayKey: string, digest: DigestResult): Promise<void> {
    const body = JSON.stringify(digest);
    const options = { access: "private", contentType: "application/json", addRandomSuffix: false, allowOverwrite: true } as const;
    await Promise.all([put(pathname(dayKey), body, options), put(LATEST, body, options)]);
}

export async function loadDigest(dayKey: string): Promise<DigestResult | null> {
    return readDigest(pathname(dayKey));
}

/** The newest delivered digest, including one rebuilt for a past day; falls back to today's key. */
export async function loadLatestDigest(): Promise<DigestResult | null> {
    return (await readDigest(LATEST)) ?? loadDigest(digestDayKey());
}
