import { OpenRouterHttpError, inspectOpenRouterFailure, retryDelayMs, toQuotaError, type QuotaService } from "./quota.js";

/**
 * OpenRouter chat completions (OpenAI-compatible) — the text engine for the digest and the teleprompter replies.
 * Audio uses Google Cloud Text-to-Speech via `tts.ts`; OpenRouter has no speech-synthesis endpoint.
 * The key comes from OPENROUTER_API_KEY; OPENROUTER_MODEL overrides the default model and
 * OPENROUTER_PROVIDER_SORT picks how OpenRouter ranks the hosts serving that model (price/throughput/latency).
 */

const ENDPOINT = "https://openrouter.ai/api/v1/chat/completions";
const DEFAULT_MODEL = "deepseek/deepseek-v4-flash-0731";
const DEFAULT_ATTEMPTS = 2;
/** Two attempts × 120 s + 2 s backoff = 242 s, inside the 300 s digest maxDuration (vercel.json); a third attempt would not fit. */
const DEFAULT_TIMEOUT_MS = 120_000;
/** A busy day's digest fills this cap; lower caps truncated mid-JSON and failed the run. Without a cap providers may reserve the model maximum (131k) and stall. */
const DEFAULT_MAX_TOKENS = 16384;
const DEFAULT_RETRY_BASE_MS = 2_000;

export function openRouterModel(env: string | undefined = process.env.OPENROUTER_MODEL): string {
    return env?.trim() || DEFAULT_MODEL;
}

export type ProviderSort = "price" | "throughput" | "latency";

/** How OpenRouter ranks providers for one model; the cheapest host that supports our parameters is the default. */
export function providerSort(env: string | undefined = process.env.OPENROUTER_PROVIDER_SORT): ProviderSort {
    const value = env?.trim().toLowerCase();
    return value === "throughput" || value === "latency" ? value : "price";
}

function apiKey(): string {
    const key = process.env.OPENROUTER_API_KEY?.trim();
    if (!key) throw new Error("OPENROUTER_API_KEY is not configured");
    return key;
}

function sleep(ms: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, ms);
    return promise;
}

/** Pulls a JSON value out of a model answer, tolerating ``` fences and prose around the object. */
export function extractJson(content: string): unknown {
    const text = content.trim();
    const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)?.[1];
    for (const candidate of [fenced, text]) {
        if (!candidate) continue;
        try {
            return JSON.parse(candidate);
        } catch {
            // try the braces inside it
        }
        const start = candidate.indexOf("{");
        const end = candidate.lastIndexOf("}");
        if (start >= 0 && end > start) {
            try {
                return JSON.parse(candidate.slice(start, end + 1));
            } catch {
                // fall through to the next candidate
            }
        }
    }
    throw new Error(`OpenRouter answer is not JSON: ${content.trim().replace(/\s+/g, " ").slice(0, 160)}`);
}

/** The model ran out of output budget mid-JSON (finish_reason "length"); the same prompt would truncate again. */
export class OpenRouterTruncatedError extends Error {
    readonly finishReason: string;
    readonly contentChars: number;
    constructor(finishReason: string, contentChars: number, preview: string) {
        super(`OpenRouter answer truncated (finish_reason=${finishReason}, ${contentChars} chars): ${preview}`);
        this.name = "OpenRouterTruncatedError";
        this.finishReason = finishReason;
        this.contentChars = contentChars;
    }
}

/** True when the answer looks like JSON cut off mid-value rather than prose or a complete invalid object. */
function looksTruncated(content: string): boolean {
    const text = content.trim();
    const inner = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)?.[1] ?? text;
    return inner.startsWith("{") && !inner.endsWith("}");
}

export interface JsonChatOptions {
    user: string;
    /** Overrides OPENROUTER_MODEL for this call (used by the offline model comparison). */
    model?: string;
    /** Used in error messages and quota alerts: "digest" or "reply". */
    service: QuotaService;
    system?: string;
    temperature?: number;
    attempts?: number;
    timeoutMs?: number;
    /** Output cap sent as max_tokens; defaults to 16384. */
    maxTokens?: number;
    /** First retry wait; doubles per attempt. Overridden in tests. */
    retryBaseMs?: number;
}

async function requestOnce(options: JsonChatOptions, key: string, model: string): Promise<unknown> {
    const response = await fetch(ENDPOINT, {
        method: "POST",
        headers: {
            authorization: `Bearer ${key}`,
            "content-type": "application/json",
            "X-Title": "asist digest",
        },
        body: JSON.stringify({
            model,
            temperature: options.temperature ?? 0.2,
            max_tokens: options.maxTokens ?? DEFAULT_MAX_TOKENS,
            response_format: { type: "json_object" },
            // Reasoning models (DeepSeek V4 Flash) otherwise spend the whole token budget thinking and return empty content.
            reasoning: { enabled: false },
            // Cheapest host by default, and only hosts that actually honour response_format (25+ serve some models).
            provider: { sort: providerSort(), require_parameters: true },
            messages: [
                ...(options.system ? [{ role: "system", content: options.system }] : []),
                { role: "user", content: options.user },
            ],
        }),
        signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
    if (!response.ok) throw new OpenRouterHttpError(response.status, await response.text());
    const body = (await response.json()) as {
        choices?: Array<{ message?: { content?: unknown; reasoning?: unknown }; finish_reason?: unknown }>;
        error?: { message?: unknown };
        provider?: unknown;
    };
    if (body.error) throw new OpenRouterHttpError(response.status, JSON.stringify(body.error));
    const choice = body.choices?.[0];
    const content = choice?.message?.content;
    const finishReason = typeof choice?.finish_reason === "string" ? choice.finish_reason : "?";
    if (typeof content !== "string" || !content.trim()) {
        if (finishReason === "length") throw new OpenRouterTruncatedError(finishReason, 0, "(empty)");
        const reasoning = typeof choice?.message?.reasoning === "string" ? choice.message.reasoning.length : 0;
        throw new Error(
            `OpenRouter (${model}, provider ${String(body.provider ?? "?")}) returned an empty answer: finish_reason=${finishReason}, reasoningChars=${reasoning}`,
        );
    }
    try {
        return extractJson(content);
    } catch (error) {
        if (finishReason === "length" || looksTruncated(content)) {
            throw new OpenRouterTruncatedError(finishReason, content.length, content.trim().replace(/\s+/g, " ").slice(0, 120));
        }
        throw error;
    }
}

/** Sends one chat request and returns the JSON answer; retries transient failures, reports exhausted credits as quota. */
export async function chatJson(options: JsonChatOptions): Promise<unknown> {
    const key = apiKey(); // fail before any attempt: a missing key is not retryable
    const model = options.model?.trim() || openRouterModel();
    const attempts = options.attempts ?? DEFAULT_ATTEMPTS;
    const started = Date.now();
    let lastError: unknown;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
        try {
            return await requestOnce(options, key, model);
        } catch (error) {
            lastError = error;
            const info = inspectOpenRouterFailure(error);
            console.error(`[asist] OpenRouter ${options.service} attempt ${attempt}/${attempts} failed after ${Date.now() - started}ms: ${error instanceof Error ? error.message.slice(0, 200) : String(error)}`);
            // A truncated answer repeats on an identical prompt: fail fast, the caller can shrink the input (digest does).
            if (error instanceof OpenRouterTruncatedError) throw error;
            // Out of credits: waiting is pointless. A rate limit gets the remaining attempts, then counts as exhausted.
            if (info.quota && (info.daily || attempt === attempts)) throw toQuotaError(options.service, model, error, info, "openrouter");
            if (info.retryable === false) throw error;
            if (attempt < attempts) await sleep(retryDelayMs(info, (options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS) * attempt));
        }
    }
    const reason = lastError instanceof Error ? lastError.message : String(lastError);
    throw new Error(`OpenRouter ${options.service} (${model}) failed after ${attempts} attempts in ${Date.now() - started}ms: ${reason}`);
}
