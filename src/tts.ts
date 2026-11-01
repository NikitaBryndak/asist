import { getVercelOidcToken } from "@vercel/oidc";
import { ExternalAccountClient, type BaseExternalAccountClient } from "google-auth-library";
import { Mp3Encoder } from "@breezystack/lamejs";
import { GoogleCloudTtsHttpError, inspectFailure, retryDelayMs, toQuotaError } from "./quota.js";

/** Google Cloud Ukrainian WaveNet (female) → LINEAR16 WAV → MP3. */
const TTS_VOICE = "uk-UA-Wavenet-B";
const URL_PATTERN = /(?:\b(?:https?|ftp):\/\/|(?<![\p{L}\p{N}])www\.)[^\s<>"']+|(?<![\p{L}\p{N}_@.-])(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+[\p{L}][\p{L}\p{N}-]{1,}(?::\d+)?(?:[/?#][^\s<>"']*)?/giu;
const SAMPLE_RATE = 24_000;
const MP3_KBPS = 64;
const MAX_CHUNK_BYTES = 4_000; // Cloud TTS request limit is 5,000 bytes.
const CONCURRENCY = 3;
const ATTEMPTS = 3;
const CALL_TIMEOUT_MS = 120_000;
const TTS_SCOPE = "https://www.googleapis.com/auth/cloud-platform";
const utf8 = new TextEncoder();

export interface SpeechResult {
    mp3: Buffer;
    durationSec: number;
}

/** Removes web URLs from audio input while retaining punctuation and email addresses. */
function stripUrls(text: string): string {
    return text
        .replace(URL_PATTERN, (url) => url.match(/[.,!?;:)\]}，。！？；：…»”’]+$/u)?.[0] ?? "")
        .replace(/\s+([,.;:!?，。！？；：])/gu, "$1")
        .replace(/\s{2,}/gu, " ")
        .trim();
}

function splitLongSentence(sentence: string, maxBytes: number): string[] {
    const chunks: string[] = [];
    let current = "";
    for (const word of sentence.match(/\S+\s*/g) ?? []) {
        if (utf8.encode(word).length > maxBytes) {
            for (const character of word) {
                if (current && utf8.encode(current + character).length > maxBytes) {
                    chunks.push(current);
                    current = "";
                }
                current += character;
            }
        } else {
            if (current && utf8.encode(current + word).length > maxBytes) {
                chunks.push(current);
                current = "";
            }
            current += word;
        }
    }
    if (current) chunks.push(current);
    return chunks;
}

/** Splits at sentence/word boundaries under Cloud TTS's byte limit, preserving all spoken words. */
export function chunkText(text: string, maxBytes = MAX_CHUNK_BYTES): string[] {
    if (!Number.isInteger(maxBytes) || maxBytes < 1) throw new Error("maxBytes must be a positive integer");
    const sentences = text.replace(/\s+/g, " ").trim().match(/[^.!?…]+[.!?…]+\s*|[^.!?…]+$/g) ?? [];
    const chunks: string[] = [];
    let current = "";
    for (const sentence of sentences) {
        const pieces = utf8.encode(sentence).length > maxBytes ? splitLongSentence(sentence, maxBytes) : [sentence];
        for (const piece of pieces) {
            if (current && utf8.encode(current + piece).length > maxBytes) {
                chunks.push(current.trim());
                current = "";
            }
            current += piece;
        }
    }
    if (current.trim()) chunks.push(current.trim());
    return chunks;
}

let authClient: BaseExternalAccountClient | undefined;

function getAuthClient(): BaseExternalAccountClient {
    if (authClient) return authClient;
    const projectId = process.env.GCP_PROJECT_ID;
    const projectNumber = process.env.GCP_PROJECT_NUMBER;
    const serviceAccountEmail = process.env.GCP_SERVICE_ACCOUNT_EMAIL;
    const poolId = process.env.GCP_WORKLOAD_IDENTITY_POOL_ID;
    const providerId = process.env.GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID;
    if (!projectId || !projectNumber || !serviceAccountEmail || !poolId || !providerId) {
        throw new Error("Google Cloud TTS Workload Identity configuration is incomplete");
    }
    const client = ExternalAccountClient.fromJSON({
        type: "external_account",
        audience: `//iam.googleapis.com/projects/${projectNumber}/locations/global/workloadIdentityPools/${poolId}/providers/${providerId}`,
        subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
        token_url: "https://sts.googleapis.com/v1/token",
        service_account_impersonation_url: `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${serviceAccountEmail}:generateAccessToken`,
        subject_token_supplier: { getSubjectToken: () => getVercelOidcToken() },
        scopes: [TTS_SCOPE],
        project_id: projectId,
    });
    if (!client) throw new Error("Could not create Google Cloud TTS Workload Identity client");
    authClient = client;
    return client;
}

async function getAccessToken(): Promise<string> {
    const result = await getAuthClient().getAccessToken();
    if (!result.token) throw new Error("Google Cloud TTS authentication returned no access token");
    return result.token;
}

/** Extracts the mono 24 kHz PCM payload from a Google Cloud LINEAR16 WAV response. */
export function extractLinear16Pcm(wav: Buffer): Buffer {
    if (wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE") {
        throw new Error("Google Cloud TTS returned invalid WAV data");
    }
    let format: Buffer | undefined;
    const data: Buffer[] = [];
    for (let offset = 12; offset + 8 <= wav.length;) {
        const name = wav.toString("ascii", offset, offset + 4);
        const length = wav.readUInt32LE(offset + 4);
        const start = offset + 8;
        if (start + length > wav.length) throw new Error("Google Cloud TTS returned truncated WAV data");
        if (name === "fmt ") format = wav.subarray(start, start + length);
        if (name === "data") data.push(wav.subarray(start, start + length));
        offset = start + length + (length & 1);
    }
    if (!format || format.length < 16 || data.length === 0) throw new Error("Google Cloud TTS WAV is missing format or audio data");
    const encoding = format.readUInt16LE(0);
    const channels = format.readUInt16LE(2);
    const sampleRate = format.readUInt32LE(4);
    const bitsPerSample = format.readUInt16LE(14);
    if (encoding !== 1 || channels !== 1 || sampleRate !== SAMPLE_RATE || bitsPerSample !== 16) {
        throw new Error(`Unexpected Google Cloud TTS audio format (${channels} channels, ${sampleRate} Hz, ${bitsPerSample} bit)`);
    }
    return Buffer.concat(data);
}

async function synthesizeChunk(text: string): Promise<Buffer> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
        try {
            const token = await getAccessToken();
            const res = await fetch("https://texttospeech.googleapis.com/v1/text:synthesize", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${token}`,
                    "Content-Type": "application/json",
                    "x-goog-user-project": process.env.GCP_PROJECT_ID!,
                },
                body: JSON.stringify({
                    input: { text },
                    voice: { languageCode: "uk-UA", name: TTS_VOICE },
                    audioConfig: { audioEncoding: "LINEAR16", sampleRateHertz: SAMPLE_RATE },
                }),
                signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
            });
            if (!res.ok) throw new GoogleCloudTtsHttpError(res.status, await res.text());
            const data = (await res.json()) as { audioContent?: string };
            if (!data.audioContent) throw new Error("Google Cloud TTS returned no audio");
            return extractLinear16Pcm(Buffer.from(data.audioContent, "base64"));
        } catch (error) {
            lastError = error;
            const info = inspectFailure(error);
            if (info.quota && (info.daily || attempt === ATTEMPTS || (error instanceof GoogleCloudTtsHttpError && error.status < 500 && error.status !== 429))) {
                throw toQuotaError("tts", TTS_VOICE, error, info, "googlecloud");
            }
            if (error instanceof GoogleCloudTtsHttpError && error.status < 500 && error.status !== 429) throw error;
            if (attempt < ATTEMPTS) {
                const { promise, resolve } = Promise.withResolvers<void>();
                setTimeout(resolve, retryDelayMs(info, 3_000 * attempt));
                await promise;
            }
        }
    }
    throw lastError instanceof Error ? lastError : new Error("Google Cloud TTS failed");
}

/** Encodes 16-bit little-endian mono PCM into MP3. */
export function pcmToMp3(pcm: Buffer): Buffer {
    const evenLength = pcm.length - (pcm.length % 2);
    const samples = new Int16Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + evenLength));
    const encoder = new Mp3Encoder(1, SAMPLE_RATE, MP3_KBPS);
    const parts: Buffer[] = [];
    const frame = 1152 * 10;
    for (let i = 0; i < samples.length; i += frame) {
        const out = encoder.encodeBuffer(samples.subarray(i, i + frame));
        if (out.length) parts.push(Buffer.from(out.buffer, out.byteOffset, out.length));
    }
    const tail = encoder.flush();
    if (tail.length) parts.push(Buffer.from(tail.buffer, tail.byteOffset, tail.length));
    return Buffer.concat(parts);
}

/** Speaks URL-free text with the female Ukrainian WaveNet voice; chunks are concatenated in order. */
export async function speak(text: string): Promise<SpeechResult> {
    const chunks = chunkText(stripUrls(text));
    if (chunks.length === 0) throw new Error("Nothing to speak");
    getAuthClient(); // Fail before retries if required deployment configuration is missing.

    const pcmParts: Buffer[] = new Array(chunks.length);
    let next = 0;
    let failed = false;
    async function worker() {
        while (!failed && next < chunks.length) {
            const index = next++;
            try {
                pcmParts[index] = await synthesizeChunk(chunks[index]);
            } catch (error) {
                failed = true;
                throw error;
            }
        }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, chunks.length) }, worker));

    const pcm = Buffer.concat(pcmParts);
    return { mp3: pcmToMp3(pcm), durationSec: Math.round(pcm.length / 2 / SAMPLE_RATE) };
}
