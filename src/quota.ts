/**
 * Detection of "quota used up / billing needed" failures for both providers: Gemini (text-to-speech)
 * and OpenRouter (digest, teleprompter). Classified here so the pipeline can tell the recipients to
 * pay instead of failing with an anonymous error.
 */

export type QuotaService = "digest" | "tts" | "reply";
export type LlmProvider = "gemini" | "openrouter";

/** Longest we wait for a per-minute limit to clear between attempts. */
const MAX_QUOTA_WAIT_MS = 30_000;

export class QuotaExhaustedError extends Error {
    constructor(
        readonly service: QuotaService,
        readonly model: string,
        /** Google's own explanation, if any. */
        readonly detail: string,
        /** True when waiting will not help (daily cap, depleted credits, or the model has no free quota at all). */
        readonly daily: boolean,
        readonly provider: LlmProvider = "gemini",
    ) {
        super(`${provider} quota exhausted (${service}, ${model}): ${detail}`);
        this.name = "QuotaExhaustedError";
    }
}

/** Non-2xx answer from the OpenRouter REST API. */
export class OpenRouterHttpError extends Error {
    constructor(
        readonly status: number,
        readonly body: string,
    ) {
        super(`OpenRouter HTTP ${status}: ${body.slice(0, 200)}`);
        this.name = "OpenRouterHttpError";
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
    /** False when repeating the request cannot help (bad key, bad request). */
    retryable?: boolean;
    /** Human-readable reason from the provider, trimmed. */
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

/** Failure info for an OpenRouter call: 402 = credits gone, 429 = rate limit, 4xx = do not retry, 5xx = transient. */
export function inspectOpenRouterFailure(error: unknown): FailureInfo {
    const status = error instanceof OpenRouterHttpError ? error.status : undefined;
    const raw = error instanceof OpenRouterHttpError ? error.body || error.message : error instanceof Error ? error.message : String(error);
    const credits = status === 402 || /insufficient credits|out of credits|payment required/i.test(raw);
    const quota = credits || status === 429;
    const delay = /"retry[_-]?after"?\s*:\s*"?(\d+(?:\.\d+)?)s?"?/i.exec(raw) ?? /try again in (\d+(?:\.\d+)?)s/i.exec(raw);
    return {
        quota,
        daily: credits || /per[- ]?day|daily/i.test(raw),
        retryAfterMs: delay ? Math.round(Number(delay[1]) * 1000) : undefined,
        retryable: status === undefined || status === 429 || status >= 500,
        detail: messageOf(raw).replace(/\s+/g, " ").trim().slice(0, 300),
    };
}

/** Wait before the next attempt: `baseMs`, or Google's retry hint (capped) for a quota hit. */
export function retryDelayMs(info: FailureInfo, baseMs: number): number {
    return info.quota ? Math.min(Math.max(baseMs, info.retryAfterMs ?? 0), MAX_QUOTA_WAIT_MS) : baseMs;
}

/**
 * Converts a final provider failure into QuotaExhaustedError when it is a quota hit.
 * Returns the original error otherwise.
 */
export function toQuotaError(
    service: QuotaService,
    model: string,
    error: unknown,
    info: FailureInfo = inspectFailure(error),
    provider: LlmProvider = "gemini",
): Error {
    if (info.quota) return new QuotaExhaustedError(service, model, info.detail, info.daily, provider);
    return error instanceof Error ? error : new Error(String(error));
}
