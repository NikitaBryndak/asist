import { updateClick, type YesClick } from "./db.js";
import { fetchOriginalText } from "./original.js";
import { timingSafeEqual } from "node:crypto";

/** Fetches the original post text for a saved press and stores it with its status (ok / partial / failed). */
export async function attachOriginal(id: number, sourceIds: string[]): Promise<YesClick | null> {
    if (sourceIds.length === 0) return updateClick(id, { original_status: "failed", original_error: "у пункту немає посилання на пост" });
    const result = await fetchOriginalText(sourceIds);
    const status = result.posts.length === 0 ? "failed" : result.errors.length > 0 ? "partial" : "ok";
    return updateClick(id, { original_text: result.text || null, original_status: status, original_error: result.errors.join("; ") || null });
}

/** True when the request carries `Authorization: Bearer <value of envName>`; false when the variable is unset. */
export function bearerOk(request: Request, envName: string): boolean {
    const secret = process.env[envName];
    if (!secret) return false;
    const given = Buffer.from(request.headers.get("authorization") ?? "");
    const expected = Buffer.from(`Bearer ${secret}`);
    return given.length === expected.length && timingSafeEqual(given, expected);
}
