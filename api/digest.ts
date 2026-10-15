import { timingSafeEqual } from "node:crypto";
import { waitUntil } from "@vercel/functions";
import { DEFAULT_WINDOW_HOURS, MAX_WINDOW_HOURS, notifyFailure, runDigest } from "../src/run.js";

/**
 * Daily digest endpoint, called by cron-job.org with `Authorization: Bearer <CRON_SECRET>`.
 *
 * cron-job.org gives up on requests after ~30 s, but a digest takes 1-3 minutes. So the default
 * is to answer 202 immediately and run the work in the background (waitUntil, bounded by maxDuration
 * in vercel.json). Failures are reported to the owner in Telegram.
 *
 * Query: ?hours=N (1-72, default 24); ?sync=1 runs inline and returns the summary (for manual testing).
 */

function authorized(request: Request): boolean {
    const secret = process.env.CRON_SECRET;
    if (!secret) return false;
    const given = Buffer.from(request.headers.get("authorization") ?? "");
    const expected = Buffer.from(`Bearer ${secret}`);
    return given.length === expected.length && timingSafeEqual(given, expected);
}

function parseHours(value: string | null): number {
    const hours = Number(value);
    return Number.isFinite(hours) && hours >= 1 ? Math.min(Math.floor(hours), MAX_WINDOW_HOURS) : DEFAULT_WINDOW_HOURS;
}

async function handle(request: Request): Promise<Response> {
    if (!authorized(request)) return Response.json({ message: "Unauthorized" }, { status: 401 });

    const url = new URL(request.url);
    const hours = parseHours(url.searchParams.get("hours"));

    if (url.searchParams.get("sync") === "1") {
        try {
            return Response.json({ ok: true, ...(await runDigest(hours)) });
        } catch (error) {
            await notifyFailure(error);
            return Response.json({ ok: false, message: error instanceof Error ? error.message : String(error) }, { status: 500 });
        }
    }

    waitUntil(
        runDigest(hours).catch(async (error: unknown) => {
            console.error("[asist] digest failed:", error);
            await notifyFailure(error);
        }),
    );
    return Response.json({ accepted: true, hours }, { status: 202 });
}

export const GET = handle;
export const POST = handle;
