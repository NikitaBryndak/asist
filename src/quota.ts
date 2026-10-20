/**
 * Detection of "Gemini quota used up / billing needed" failures (HTTP 429, RESOURCE_EXHAUSTED).
 * Both Gemini callers (digest via the SDK, TTS via fetch) classify their failures here, so the
 * pipeline can tell the recipients to pay instead of failing with an anonymous error.
 */

export type QuotaService = "digest" | "tts";

/** Longest we wait for a per-minute limit to clear between attempts. */
const MAX_QUOTA_WAIT_MS = 30_000;

export class QuotaExhaustedError extends Error {
    constructor(
        readonly service: QuotaService,
        readonly model: string,
        /** Google's own explanation, if any. */
        readonly detail: string,
        /** True when waiting will not help (daily cap, or the model has no free quota at all). */
        readonly daily: boolean,
    ) {
        super(`Gemini quota exhausted (${service}, ${model}): ${detail}`);
        this.name = "QuotaExhaustedError";
    }
}

/** Non-2xx answer from the Gemini REST API. */
export class GeminiHttpError extends Error {
    constructor(
        readonly status: number,
        readonly body: string,
        label: string,
    ) {
        super(`${label} HTTP ${status}: ${body.slice(0, 200)}`);
        this.name = "GeminiHttpError";
    }
}

export interface FailureInfo {
    /** Rate/quota limit hit (HTTP 429 or RESOURCE_EXHAUSTED). */
    quota: boolean;
    /** Waiting will not help: daily cap or `limit: 0` (model not available on the free tier). */
    daily: boolean;
    retryAfterMs?: number;
    /** Human-readable reason from Google, trimmed. */
    detail: string;
}

function messageOf(body: string): string {
    try {
        const parsed = JSON.parse(body) as { error?: { message?: unknown } };
        if (typeof parsed.error?.message === "string") return parsed.error.message;
    } catch {
        // not JSON: use as is
    }
    return body;
}

/** Reads status/body from either a GeminiHttpError or an SDK GoogleGenerativeAIFetchError. */
export function inspectFailure(error: unknown): FailureInfo {
    const e = error as { status?: unknown; body?: unknown; errorDetails?: unknown; message?: unknown } | null;
    const status = typeof e?.status === "number" ? e.status : undefined;
    const message = typeof e?.message === "string" ? e.message : String(error);
    let raw: string;
    if (typeof e?.body === "string") raw = e.body;
    else if (e?.errorDetails !== undefined) raw = `${message} ${JSON.stringify(e.errorDetails)}`;
    else raw = message;

    const quota = status === 429 || /RESOURCE_EXHAUSTED/.test(raw);
    const daily = quota && (/PerDay/i.test(raw) || /limit:\s*0\b/.test(raw) || /"limit"\s*:\s*"?0\b/.test(raw));
    const delay = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(raw) ?? /retry in (\d+(?:\.\d+)?)s/i.exec(raw);
    const shown = typeof e?.body === "string" ? messageOf(e.body) : (/\]\s+(.*)$/s.exec(message)?.[1] ?? message);
    return {
        quota,
        daily,
        retryAfterMs: delay ? Math.round(Number(delay[1]) * 1000) : undefined,
        detail: shown.replace(/\s+/g, " ").trim().slice(0, 300),
    };
}

/** Wait before the next attempt: `baseMs`, or Google's retry hint (capped) for a quota hit. */
export function retryDelayMs(info: FailureInfo, baseMs: number): number {
    return info.quota ? Math.min(Math.max(baseMs, info.retryAfterMs ?? 0), MAX_QUOTA_WAIT_MS) : baseMs;
}

/**
 * Converts a final Gemini failure into QuotaExhaustedError when it is a quota hit.
 * Returns the original error otherwise.
 */
export function toQuotaError(service: QuotaService, model: string, error: unknown, info: FailureInfo = inspectFailure(error)): Error {
    if (info.quota) return new QuotaExhaustedError(service, model, info.detail, info.daily);
    return error instanceof Error ? error : new Error(String(error));
}
