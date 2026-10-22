import { timingSafeEqual } from "node:crypto";
import { waitUntil } from "@vercel/functions";
import { resolveRecipients } from "../src/recipients.js";
import { digestDayKey, loadDigest } from "../src/store.js";
import { downloadFile, sendText, type TgUpdate } from "../src/telegram.js";
import { makeTeleprompter, pickNewsNumber } from "../src/voice.js";

/**
 * Telegram webhook for voice replies. The director sends a voice note with a news number from today's digest;
 * the bot answers with a short teleprompter text for that item. Accepted from every chat in TELEGRAM_CHAT_IDS.
 * Telegram must be registered with setWebhook(secret_token = TELEGRAM_WEBHOOK_SECRET).
 */

function secretOk(request: Request): boolean {
    const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
    if (!secret) return false;
    const given = Buffer.from(request.headers.get("x-telegram-bot-api-secret-token") ?? "");
    const expected = Buffer.from(secret);
    return given.length === expected.length && timingSafeEqual(given, expected);
}

function escapeHtml(value: string): string {
    return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

async function handleVoice(chatId: string, voice: { file_id: string; mime_type?: string }): Promise<void> {
    const digest = await loadDigest(digestDayKey());
    if (!digest || digest.news.length === 0) {
        await sendText(chatId, "Сьогоднішнього дайджесту ще немає, спершу має прийти новина за добу.");
        return;
    }
    const { bytes } = await downloadFile(voice.file_id);
    const number = await pickNewsNumber(bytes, voice.mime_type ?? "audio/ogg", digest.news.length);
    if (number === null) {
        await sendText(chatId, `Номер новини не розчула. Назвіть число від 1 до ${digest.news.length}.`);
        return;
    }
    const text = await makeTeleprompter(digest.news[number - 1]);
    await sendText(chatId, escapeHtml(text));
}

async function handle(request: Request): Promise<Response> {
    if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
    if (!secretOk(request)) return new Response("Unauthorized", { status: 401 });

    const update = (await request.json()) as TgUpdate;
    const voice = update.message?.voice;
    if (!update.message || !voice) return new Response("ok");

    const chatId = String(update.message.chat.id);
    if (!resolveRecipients().includes(chatId)) return new Response("ok");

    // Gemini takes a while; answer Telegram at once so it does not retry the update.
    waitUntil(
        handleVoice(chatId, voice).catch(async (error: unknown) => {
            console.error("[asist] voice reply failed:", error);
            await sendText(chatId, "Не вдалося обробити голосове, спробуйте ще раз.").catch(() => undefined);
        }),
    );
    return new Response("ok");
}

export const POST = handle;
