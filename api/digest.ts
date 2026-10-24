import { timingSafeEqual } from "node:crypto";
import { waitUntil } from "@vercel/functions";
import { DEFAULT_WINDOW_HOURS, MAX_WINDOW_HOURS, notifyFailure, runDigest, type DigestOptions } from "../src/run.js";
import { kyivDayLabel, kyivDayWindow } from "../src/day-window.js";

/**
 * Daily digest endpoint, called by cron-job.org with `Authorization: Bearer <CRON_SECRET>`.
 *
 * cron-job.org gives up on requests after ~30 s, but a digest takes 1-3 minutes. So the default
 * is to answer 202 immediately and run the work in the background (waitUntil, bounded by maxDuration
 * in vercel.json). Failures are reported to the owner in Telegram.
 *
 * Query: ?hours=N (1-72, default 24); ?sync=1 runs inline and returns the summary (for manual testing);
 *        ?day=YYYY-MM-DD rebuilds that full Kyiv day as if it were today's run (stored under that day's key).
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

/** Options for rebuilding a past Kyiv day; null when the day label is invalid or the day has not ended yet. */
function dayOptions(day: string | null): { options: DigestOptions; hours: number } | Response | null {
    if (!day) return null;
    const window = kyivDayWindow(day);
    if (!window) return Response.json({ message: "day must be a real date in YYYY-MM-DD form" }, { status: 400 });
    if (window.untilMs > Date.now()) return Response.json({ message: "day has not ended yet, use ?hours= for a live window" }, { status: 400 });
    const label = kyivDayLabel(window.day);
    return {
        options: { untilMs: window.untilMs, dateLabel: label, windowLabel: `за ${label}`, dayKey: window.day },
        hours: Math.round((window.untilMs - window.sinceMs) / 3_600_000),
    };
}

async function handle(request: Request): Promise<Response> {
    if (!authorized(request)) return Response.json({ message: "Unauthorized" }, { status: 401 });

    const url = new URL(request.url);
    const day = dayOptions(url.searchParams.get("day"));
    if (day instanceof Response) return day;
    const hours = day?.hours ?? parseHours(url.searchParams.get("hours"));
    const options = day?.options ?? {};

    if (url.searchParams.get("sync") === "1") {
        try {
            return Response.json({ ok: true, ...(await runDigest(hours, options)) });
        } catch (error) {
            await notifyFailure(error);
            return Response.json({ ok: false, message: error instanceof Error ? error.message : String(error) }, { status: 500 });
        }
    }

    waitUntil(
        runDigest(hours, options).catch(async (error: unknown) => {
            console.error("[asist] digest failed:", error);
            await notifyFailure(error);
        }),
    );
    return Response.json({ accepted: true, hours, ...(options.dayKey ? { day: options.dayKey } : {}) }, { status: 202 });
}

export const GET = handle;
export const POST = handle;
