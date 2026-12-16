import { ensureSchema } from "../src/db.js";
import { getWebhookInfo, setWebhook } from "../src/telegram.js";
import { bearerOk } from "../src/yes.js";

/**
 * One-time setup after deploy, needs `Authorization: Bearer <HERMES_API_TOKEN>`.
 *   GET  /api/setup -> current webhook info (url, allowed_updates, last error) and whether the database answers
 *   POST /api/setup -> creates the table and re-registers the Telegram webhook at <this host>/api/telegram
 *                      with TELEGRAM_WEBHOOK_SECRET and allowed_updates ["message", "callback_query"]
 */

const ALLOWED_UPDATES = ["message", "callback_query"];

async function database(): Promise<{ ok: boolean; error?: string }> {
    try {
        await ensureSchema();
        return { ok: true };
    } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
}

async function handle(request: Request): Promise<Response> {
    if (!bearerOk(request, "HERMES_API_TOKEN")) return Response.json({ message: "Unauthorized" }, { status: 401 });
    try {
        if (request.method === "POST") {
            const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
            if (!secret) return Response.json({ message: "TELEGRAM_WEBHOOK_SECRET is not configured" }, { status: 500 });
            await setWebhook(new URL("/api/telegram", request.url).toString(), secret, ALLOWED_UPDATES);
        }
        const info = await getWebhookInfo();
        return Response.json({
            database: await database(),
            webhook: { url: info.url, allowed_updates: info.allowed_updates, pending: info.pending_update_count, last_error: info.last_error_message ?? null },
        });
    } catch (error) {
        return Response.json({ message: error instanceof Error ? error.message : String(error) }, { status: 500 });
    }
}

export const GET = handle;
export const POST = handle;
