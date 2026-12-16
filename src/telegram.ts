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

/** One inline button; `callback_data` is at most 64 bytes. */
export interface InlineButton {
    text: string;
    callback_data: string;
}

/** Rows of inline buttons shown under a message. */
export type InlineKeyboard = InlineButton[][];

function markup(keyboard?: InlineKeyboard): Record<string, unknown> {
    return keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {};
}

/** Sends HTML text to one chat, optionally with inline buttons under it. */
export async function sendText(chatId: string, html: string, keyboard?: InlineKeyboard): Promise<void> {
    await call("sendMessage", { chat_id: chatId, text: html, parse_mode: "HTML", disable_web_page_preview: true, ...markup(keyboard) }, JSON_TIMEOUT_MS);
}

/** Replaces the text (and buttons) of a message the bot sent. Pressing a button that leads to the same content is not an error. */
export async function editText(chatId: string, messageId: number, html: string, keyboard?: InlineKeyboard): Promise<void> {
    try {
        await call(
            "editMessageText",
            { chat_id: chatId, message_id: messageId, text: html, parse_mode: "HTML", disable_web_page_preview: true, ...markup(keyboard) },
            JSON_TIMEOUT_MS,
        );
    } catch (error) {
        if (error instanceof Error && /message is not modified/i.test(error.message)) return;
        throw error;
    }
}

/** Stops the button's loading spinner; `text` is shown as a short toast. */
export async function answerCallback(callbackQueryId: string, text?: string): Promise<void> {
    await call("answerCallbackQuery", { callback_query_id: callbackQueryId, ...(text ? { text } : {}) }, JSON_TIMEOUT_MS);
}

/** Points the bot at the webhook URL; the carousel needs `callback_query` besides `message`. */
export async function setWebhook(url: string, secretToken: string, allowedUpdates: string[]): Promise<void> {
    await call("setWebhook", { url, secret_token: secretToken, allowed_updates: allowedUpdates }, JSON_TIMEOUT_MS);
}

export interface WebhookInfo {
    url: string;
    pending_update_count: number;
    allowed_updates?: string[];
    last_error_message?: string;
    last_error_date?: number;
}

export async function getWebhookInfo(): Promise<WebhookInfo> {
    return call<WebhookInfo>("getWebhookInfo", {}, JSON_TIMEOUT_MS);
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
    message?: {
        chat: { id: number; type: string; first_name?: string; username?: string };
        text?: string;
        /** Present but ignored: voice notes are not processed, only typed numbers are. */
        voice?: { file_id: string; mime_type?: string; duration: number };
    };
    /** A press on an inline button (carousel Back / Yes / Next). */
    callback_query?: {
        id: string;
        from: { id: number; first_name?: string; last_name?: string; username?: string };
        message?: { message_id: number; chat: { id: number; type: string } };
        data?: string;
    };
}

/** Pending updates (used only by the chat-id helper script). */
export async function getUpdates(): Promise<TgUpdate[]> {
    return call<TgUpdate[]>("getUpdates", { timeout: 0, allowed_updates: ["message"] }, JSON_TIMEOUT_MS);
}

