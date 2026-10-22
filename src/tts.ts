import { Mp3Encoder } from "@breezystack/lamejs";
import { GeminiHttpError, inspectFailure, retryDelayMs, toQuotaError } from "./quota.js";

/**
 * Gemini text-to-speech → MP3 (pure JS encoder, so it runs on Vercel without ffmpeg).
 * Gemini returns raw 16-bit mono PCM at 24 kHz.
 */

const TTS_MODEL = process.env.ASIST_TTS_MODEL || "gemini-2.5-pro-preview-tts";
const TTS_VOICE = process.env.ASIST_TTS_VOICE || "Charon";
const SAMPLE_RATE = 24_000;
const MP3_KBPS = 64;
const CHUNK_CHARS = 1800;
const CONCURRENCY = 3;
const ATTEMPTS = 3;
const CALL_TIMEOUT_MS = 120_000;
const STYLE_PREFIX = "Прочитай українською спокійним, впевненим голосом диктора новин, природним темпом: ";

export interface SpeechResult {
    mp3: Buffer;
    durationSec: number;
}

/** Splits text at sentence boundaries into pieces of at most `max` characters (a single longer sentence stays whole). */
export function chunkText(text: string, max = CHUNK_CHARS): string[] {
    const sentences = text.replace(/\s+/g, " ").trim().match(/[^.!?…]+[.!?…]+\s*|[^.!?…]+$/g) ?? [];
    const chunks: string[] = [];
    let current = "";
    for (const sentence of sentences) {
        if (current && current.length + sentence.length > max) {
            chunks.push(current.trim());
            current = "";
        }
        current += sentence;
    }
    if (current.trim()) chunks.push(current.trim());
    return chunks;
}

async function synthesizeChunk(text: string, apiKey: string): Promise<Buffer> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
        try {
            const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${TTS_MODEL}:generateContent`, {
                method: "POST",
                headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
                body: JSON.stringify({
                    contents: [{ parts: [{ text: STYLE_PREFIX + text }] }],
                    generationConfig: {
                        responseModalities: ["AUDIO"],
                        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: TTS_VOICE } } },
                    },
                }),
                signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
            });
            if (!res.ok) throw new GeminiHttpError(res.status, await res.text(), "Gemini TTS");
            const data = (await res.json()) as { candidates?: Array<{ content?: { parts?: Array<{ inlineData?: { data?: string } }> } }> };
            const base64 = data.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
            if (!base64) throw new Error("Gemini TTS returned no audio");
            return Buffer.from(base64, "base64");
        } catch (error) {
            lastError = error;
            const info = inspectFailure(error);
            // Daily cap / no free quota: waiting is pointless. A per-minute limit gets the attempts, then counts as exhausted too.
            if (info.quota && (info.daily || attempt === ATTEMPTS)) throw toQuotaError("tts", TTS_MODEL, error, info);
            if (attempt < ATTEMPTS) {
                const { promise, resolve } = Promise.withResolvers<void>();
                setTimeout(resolve, retryDelayMs(info, 3_000 * attempt));
                await promise;
            }
        }
    }
    throw lastError instanceof Error ? lastError : new Error("Gemini TTS failed");
}

/** Encodes 16-bit little-endian mono PCM into MP3. */
export function pcmToMp3(pcm: Buffer): Buffer {
    const evenLength = pcm.length - (pcm.length % 2);
    // Copy into a fresh ArrayBuffer: a Buffer's byteOffset may be odd, which an Int16Array view forbids.
    const samples = new Int16Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + evenLength));
    const encoder = new Mp3Encoder(1, SAMPLE_RATE, MP3_KBPS);
    const parts: Buffer[] = [];
    const frame = 1152 * 10;
    for (let i = 0; i < samples.length; i += frame) {
        const out = encoder.encodeBuffer(samples.subarray(i, i + frame));
        if (out.length) parts.push(Buffer.from(out.buffer, out.byteOffset, out.length)); // lamejs returns an Int8Array view
    }
    const tail = encoder.flush();
    if (tail.length) parts.push(Buffer.from(tail.buffer, tail.byteOffset, tail.length));
    return Buffer.concat(parts);
}

/** Speaks the text with Gemini TTS; chunks run with bounded parallelism and are concatenated in order. */
export async function speak(text: string): Promise<SpeechResult> {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) throw new Error("GEMINI_API_KEY is not configured");
    const chunks = chunkText(text);
    if (chunks.length === 0) throw new Error("Nothing to speak");

    const pcmParts: Buffer[] = new Array(chunks.length);
    let next = 0;
    let failed = false;
    async function worker() {
        while (!failed && next < chunks.length) {
            const index = next;
            next += 1;
            try {
                pcmParts[index] = await synthesizeChunk(chunks[index], apiKey!);
            } catch (error) {
                failed = true; // stop the sibling workers from burning more quota on a doomed run
                throw error;
            }
        }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, chunks.length) }, worker));

    const pcm = Buffer.concat(pcmParts);
    return { mp3: pcmToMp3(pcm), durationSec: Math.round(pcm.length / 2 / SAMPLE_RATE) };
}
