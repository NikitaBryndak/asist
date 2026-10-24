/**
 * Explicit Kyiv calendar-day windows, used to rebuild a digest for a past day as if it were today's run.
 * Kyiv switches between UTC+2 and UTC+3, so every boundary is derived from the offset at that instant
 * instead of assuming +02:00 or +03:00.
 */

const KYIV = "Europe/Kyiv";

/** Milliseconds by which Kyiv local time is ahead of UTC at `atMs`. */
function kyivOffsetMs(atMs: number): number {
    const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: KYIV,
        hour12: false,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
    }).formatToParts(new Date(atMs));
    const value = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
    const asUtc = Date.UTC(value("year"), value("month") - 1, value("day"), value("hour") % 24, value("minute"), value("second"));
    return asUtc - atMs;
}

/** UTC instant of Kyiv local midnight that starts `day` ("YYYY-MM-DD"). */
export function kyivMidnight(day: string): number {
    const guess = Date.parse(`${day}T00:00:00Z`);
    // Two passes: the first lands off the offset, the second re-measures at the corrected instant (DST-safe).
    return guess - kyivOffsetMs(guess - kyivOffsetMs(guess));
}

export interface DayWindow {
    /** The Kyiv day, "YYYY-MM-DD". */
    day: string;
    /** First instant of the day, UTC ms. */
    sinceMs: number;
    /** First instant after the day, UTC ms (25 h later on the day the clocks go back). */
    untilMs: number;
}

/** Full Kyiv calendar day `day`, or null when the label is not a real date in YYYY-MM-DD form. */
export function kyivDayWindow(day: string): DayWindow | null {
    if (!/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(day)) return null;
    const sinceMs = kyivMidnight(day);
    const nextDay = new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    const untilMs = kyivMidnight(nextDay);
    // 2026-02-31 rolls over in JS; the formatted date catches that.
    if (new Date(sinceMs).toLocaleDateString("sv-SE", { timeZone: KYIV }) !== day) return null;
    if (!Number.isFinite(sinceMs) || !Number.isFinite(untilMs) || untilMs <= sinceMs) return null;
    return { day, sinceMs, untilMs };
}

/** Ukrainian label of a Kyiv day, e.g. "23 жовтня". */
export function kyivDayLabel(day: string): string {
    return new Date(`${day}T12:00:00Z`).toLocaleDateString("uk-UA", { day: "numeric", month: "long", timeZone: KYIV });
}
