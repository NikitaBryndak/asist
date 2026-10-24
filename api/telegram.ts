import { timingSafeEqual } from "node:crypto";
import { waitUntil } from "@vercel/functions";
import { resolveRecipients } from "../src/recipients.js";
import { loadLatestDigest } from "../src/store.js";
import { sendText, type TgUpdate } from "../src/telegram.js";
import { makeTeleprompter, parseNewsNumbers } from "../src/voice.js";
import { getMode, modeLabel, parseModeCommand, setMode, type DigestMode } from "../src/prefs.js";

/**
 * Telegram webhook for replies from the director.
 * - /voice, /text, /mode, /start: switch or report the delivery mode (audio + text, or text only).
 * - Typed numbers ("1 2 5 19"): teleprompter text for those digest items.
 * Voice notes are not processed; accepted from every chat in TELEGRAM_CHAT_IDS.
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

/** Saves the chosen mode and confirms it; the person is told when the switch did not stick. */
async function applyMode(chatId: string, mode: DigestMode): Promise<void> {
    try {
        await setMode(chatId, mode);
        await sendText(chatId, `Готово: дайджест приходитиме ${modeLabel(mode)}.`);
    } catch (error) {
        console.error("[asist] saving digest mode failed:", error);
        await sendText(chatId, "Не вдалося зберегти вибір, спробуйте ще раз.");
    }
}

async function showMode(chatId: string): Promise<void> {
    const mode = await getMode(chatId);
    await sendText(chatId, `Зараз дайджест приходить ${modeLabel(mode)}.\nПеремикачі: /voice — аудіо і текст, /text — лише текст без аудіо.`);
}

/** Typed numbers ("1 2 5 19"): one message with the teleprompter text of each named item, in the order typed. */
async function handleText(chatId: string, text: string): Promise<void> {
    const digest = await loadLatestDigest();
    if (!digest || digest.news.length === 0) {
        await sendText(chatId, "Сьогоднішнього дайджесту ще немає, спершу має прийти новина за добу.");
        return;
    }
    const { numbers, invalid } = parseNewsNumbers(text, digest.news.length);
    if (numbers.length === 0) {
        await sendText(chatId, `Напишіть номери новин від 1 до ${digest.news.length} через пробіл або кому, наприклад 1 2 5 19.`);
        return;
    }
    const blocks: string[] = [];
    for (const n of numbers) {
        const item = await makeTeleprompter(digest.news[n - 1]);
        blocks.push(`<b>${n}.</b> ${escapeHtml(item)}`);
    }
    if (invalid.length > 0) blocks.push(`Немає в дайджесті: ${invalid.join(", ")}`);
    await sendText(chatId, blocks.join("\n\n"));
    console.log(`[asist] teleprompter sent for ${numbers.join(",")} (digest has ${digest.news.length} items)`);
}

async function handle(request: Request): Promise<Response> {
    if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
    if (!secretOk(request)) return new Response("Unauthorized", { status: 401 });

    const update = (await request.json()) as TgUpdate;
    const message = update.message;
    if (!message) return new Response("ok");

    const chatId = String(message.chat.id);
    if (!resolveRecipients().includes(chatId)) return new Response("ok");

    let job: Promise<void>;
    const command = parseModeCommand(message.text);
    if (command) {
        job = command.kind === "set" ? applyMode(chatId, command.mode) : showMode(chatId);
    } else if (message.text) {
        job = handleText(chatId, message.text);
    } else if (message.voice) {
        job = sendText(chatId, "Голосові повідомлення я не обробляю. Напишіть номери новин через пробіл, наприклад: 1 2 5 19.");
    } else {
        return new Response("ok");
    }

    // Gemini takes a while; answer Telegram at once so it does not retry the update.
    waitUntil(
        job.catch(async (error: unknown) => {
            console.error("[asist] reply failed:", error);
            await sendText(chatId, "Не вдалося обробити повідомлення, спробуйте ще раз.").catch(() => undefined);
        }),
    );
    return new Response("ok");
}

export const POST = handle;
