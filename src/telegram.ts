/** Minimal Telegram Bot API client (global fetch). Recipients are resolved in recipients.ts. */

const JSON_TIMEOUT_MS = 15_000;
const UPLOAD_TIMEOUT_MS = 60_000;
const MAX_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [500, 1500] as const;

interface TgResponse<T> {
    ok: boolean;
    result?: T;
    description?: string;
    error_code?: number;
}

function env(name: string): string {
    const value = process.env[name];
    if (!value) throw new Error(`${name} is not configured`);
    return value;
}

function pause(ms: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, ms);
    return promise;
}

/** One Bot API call with retry on network errors, 429 and 5xx. `body` is JSON or FormData. */
async function call<T>(method: string, body: Record<string, unknown> | FormData, timeoutMs: number): Promise<T> {
    const url = `https://api.telegram.org/bot${env("TELEGRAM_BOT_TOKEN")}/${method}`;
    const isForm = body instanceof FormData;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
        const last = attempt === MAX_ATTEMPTS - 1;
        let res: TgResponse<T>;
        try {
            const response = await fetch(url, {
                method: "POST",
                headers: isForm ? undefined : { "Content-Type": "application/json" },
                body: isForm ? body : JSON.stringify(body),
                signal: AbortSignal.timeout(timeoutMs),
            });
            res = (await response.json()) as TgResponse<T>;
        } catch (error) {
            if (last) throw error;
            await pause(RETRY_DELAYS_MS[attempt] ?? 1500);
            continue;
        }
        if (res.ok && res.result !== undefined) return res.result;
        const retryable = res.error_code === 429 || (res.error_code !== undefined && res.error_code >= 500);
        if (!retryable || last) throw new Error(res.description || `Telegram ${method} failed`);
        await pause(RETRY_DELAYS_MS[attempt] ?? 1500);
    }
    throw new Error(`Telegram ${method} exhausted retries`);
}

/** Sends HTML text to one chat. */
export async function sendText(chatId: string, html: string): Promise<void> {
    await call("sendMessage", { chat_id: chatId, text: html, parse_mode: "HTML", disable_web_page_preview: true }, JSON_TIMEOUT_MS);
}

/** Sends an MP3 as a playable audio message to one chat. */
export async function sendAudioFile(
    chatId: string,
    mp3: Uint8Array,
    opts: { filename: string; title?: string; performer?: string; durationSec?: number; caption?: string },
): Promise<void> {
    const form = new FormData();
    form.set("chat_id", chatId);
    form.set("audio", new Blob([mp3 as BlobPart], { type: "audio/mpeg" }), opts.filename);
    if (opts.title) form.set("title", opts.title);
    if (opts.performer) form.set("performer", opts.performer);
    if (opts.durationSec) form.set("duration", String(opts.durationSec));
    if (opts.caption) {
        form.set("caption", opts.caption);
        form.set("parse_mode", "HTML");
    }
    await call("sendAudio", form, UPLOAD_TIMEOUT_MS);
}

export interface TgUpdate {
    update_id: number;
    message?: { chat: { id: number; type: string; first_name?: string; username?: string }; text?: string; voice?: { file_id: string; mime_type?: string; duration: number } };
}

/** Pending updates (used only by the chat-id helper script). */
export async function getUpdates(): Promise<TgUpdate[]> {
    return call<TgUpdate[]>("getUpdates", { timeout: 0, allowed_updates: ["message"] }, JSON_TIMEOUT_MS);
}

/** Downloads a file the bot can read (e.g. a voice note) by file_id. */
export async function downloadFile(fileId: string): Promise<{ bytes: Uint8Array; filePath: string }> {
    const info = await call<{ file_path?: string }>("getFile", { file_id: fileId }, JSON_TIMEOUT_MS);
    if (!info.file_path) throw new Error("Telegram getFile returned no file_path");
    const res = await fetch(`https://api.telegram.org/file/bot${env("TELEGRAM_BOT_TOKEN")}/${info.file_path}`, {
        signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`Telegram file download failed: HTTP ${res.status}`);
    return { bytes: new Uint8Array(await res.arrayBuffer()), filePath: info.file_path };
}
