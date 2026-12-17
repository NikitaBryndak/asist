import { renderSlide } from "../src/carousel.js";
import { formatNumberPrompt } from "../src/format.js";
import { resolveRecipients } from "../src/recipients.js";
import { buttonsReachWebhook } from "../src/run.js";
import { digestDayKey, loadDigest } from "../src/store.js";
import { sendText } from "../src/telegram.js";
import { bearerOk } from "../src/yes.js";

/**
 * Re-sends an already stored digest as the ⬅️ / ✅ / ➡️ button message. Nothing is scraped or generated,
 * so it costs no OpenRouter call. Needs `Authorization: Bearer <HERMES_API_TOKEN>`.
 *   POST /api/resend[?day=YYYY-MM-DD][&to=owner|all|<chat id>]
 * `day` defaults to today in Kyiv. `to` defaults to the owner (first id in TELEGRAM_CHAT_IDS); `all` sends
 * to every recipient and must be asked for explicitly; a chat id must be one of the configured recipients.
 */

function json(body: unknown, status = 200): Response {
    return Response.json(body, { status });
}

function pickTargets(to: string, recipients: string[]): string[] | null {
    if (to === "owner") return [recipients[0]];
    if (to === "all") return recipients;
    return recipients.includes(to) ? [to] : null;
}

async function handle(request: Request): Promise<Response> {
    if (!bearerOk(request, "HERMES_API_TOKEN")) return json({ message: "Unauthorized" }, 401);
    if (request.method !== "POST") return json({ message: "Method Not Allowed" }, 405);
    const url = new URL(request.url);
    const day = url.searchParams.get("day") ?? digestDayKey();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return json({ message: "day must be YYYY-MM-DD" }, 400);
    try {
        const targets = pickTargets(url.searchParams.get("to") ?? "owner", resolveRecipients());
        if (!targets) return json({ message: "to must be owner, all, or one of the configured chat ids" }, 400);
        const digest = await loadDigest(day);
        if (!digest) return json({ message: `no stored digest for ${day}` }, 404);
        if (!(await buttonsReachWebhook())) {
            return json({ message: "the Telegram webhook does not receive button presses; run POST /api/setup first" }, 409);
        }
        const carousel = renderSlide(digest, day, 0);
        if (!carousel) return json({ message: `digest for ${day} has no news to show` }, 422);
        const deliveries: Array<{ chatId: string; ok: boolean; error?: string }> = [];
        for (const chatId of targets) {
            try {
                await sendText(chatId, carousel.text, carousel.keyboard);
                if (digest.news.length > 0) await sendText(chatId, formatNumberPrompt(digest));
                deliveries.push({ chatId, ok: true });
            } catch (error) {
                deliveries.push({ chatId, ok: false, error: error instanceof Error ? error.message : String(error) });
            }
        }
        const ok = deliveries.some((d) => d.ok);
        return json({ ok, day, slides: digest.news.length, deliveries }, ok ? 200 : 502);
    } catch (error) {
        console.error("[asist] resend failed:", error);
        return json({ message: error instanceof Error ? error.message : String(error) }, 500);
    }
}

export const GET = handle;
export const POST = handle;
