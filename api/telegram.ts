import { timingSafeEqual } from "node:crypto";
import { waitUntil } from "@vercel/functions";
import { resolveRecipients } from "../src/recipients.js";
import { parseCallbackData, renderSlide } from "../src/carousel.js";
import { insertClick } from "../src/db.js";
import { loadDigest, loadLatestDigest } from "../src/store.js";
import { answerCallback, editText, sendText, type TgUpdate } from "../src/telegram.js";
import { makeTeleprompter, parseNewsNumbers } from "../src/voice.js";
import { attachOriginal } from "../src/yes.js";

/**
 * Telegram webhook for replies from the director.
 * - /start (or any slash command): help — the digest arrives as text with links (audio only with DIGEST_AUDIO).
 * - Typed numbers ("1 2 5 19"): teleprompter text for those digest items.
 * - Carousel buttons under the digest: ⬅️ / ➡️ edit the message to the previous / next item, ✅ saves the
 *   current item (summary + original post text) to the database for Hermes.
 * Voice notes are not processed; accepted from every chat in TELEGRAM_CHAT_IDS.
 * Telegram must be registered with setWebhook(secret_token = TELEGRAM_WEBHOOK_SECRET,
 * allowed_updates = ["message", "callback_query"]); POST /api/setup does that.
 */

type CallbackQuery = NonNullable<TgUpdate["callback_query"]>;

function personName(from: CallbackQuery["from"]): string {
    const full = [from.first_name, from.last_name].filter(Boolean).join(" ");
    return from.username ? `${full} (@${from.username})`.trim() : full;
}

/** One button press: move between slides, or save the current slide. */
async function handleCallback(query: CallbackQuery, chatId: string): Promise<void> {
    const press = parseCallbackData(query.data);
    const messageId = query.message?.message_id;
    if (!press || messageId === undefined) {
        await answerCallback(query.id);
        return;
    }
    const digest = await loadDigest(press.day);
    const view = digest ? renderSlide(digest, press.day, press.index) : null;
    if (!view) {
        await answerCallback(query.id, "Цей дайджест більше не доступний.");
        return;
    }

    if (press.op === "nav") {
        await editText(chatId, messageId, view.text, view.keyboard);
        await answerCallback(query.id);
        return;
    }

    const { slide } = view;
    let saved: { id: number; created: boolean };
    try {
        saved = await insertClick({
            digestDay: press.day,
            itemKey: slide.key,
            itemKind: slide.kind,
            itemNumber: slide.number,
            importance: slide.importance,
            chatId,
            userId: String(query.from.id),
            userName: personName(query.from),
            title: slide.title,
            summary: slide.summary,
            action: slide.action,
            links: slide.links,
            sourceIds: slide.sourceIds,
        });
    } catch (error) {
        console.error("[asist] saving ✅ failed:", error);
        await answerCallback(query.id, "Не вдалося зберегти, спробуйте ще раз.");
        return;
    }
    await answerCallback(query.id, saved.created ? "✅ Збережено" : "Вже збережено раніше");
    if (saved.created) {
        await attachOriginal(saved.id, slide.sourceIds).catch((error: unknown) => console.error(`[asist] original text for #${saved.id} failed:`, error));
    }
    console.log(`[asist] ✅ ${press.day} ${slide.key} by ${query.from.id}: ${saved.created ? `saved #${saved.id}` : "already saved"}`);
}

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

/** /start (and any slash command, incl. the old /voice /text /mode): the digest arrives as text, audio only when DIGEST_AUDIO is on. */
async function showHelp(chatId: string): Promise<void> {
    await sendText(chatId, "Дайджест приходить текстом з посиланнями.\nНапишіть номери новин через пробіл, наприклад: 1 2 5 19 — надішлю короткий текст для телесуфлера.");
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

    const query = update.callback_query;
    if (query) {
        const chatId = String(query.message?.chat.id ?? query.from.id);
        if (!resolveRecipients().includes(chatId)) return new Response("ok");
        waitUntil(
            handleCallback(query, chatId).catch(async (error: unknown) => {
                console.error("[asist] button press failed:", error);
                await answerCallback(query.id, "Не вдалося, спробуйте ще раз.").catch(() => undefined);
            }),
        );
        return new Response("ok");
    }

    const message = update.message;
    if (!message) return new Response("ok");

    const chatId = String(message.chat.id);
    if (!resolveRecipients().includes(chatId)) return new Response("ok");

    let job: Promise<void>;
    if (message.text?.trim().startsWith("/")) {
        job = showHelp(chatId);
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
