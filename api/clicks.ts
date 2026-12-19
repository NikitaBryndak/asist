import { deleteClick, EDITABLE_FIELDS, getClick, listClicks, updateClick, type ClickUpdate, type EditableField } from "../src/db.js";
import { attachOriginal, bearerOk } from "../src/yes.js";

/**
 * Saved ✅ presses for Hermes (read and edit). Every request needs `Authorization: Bearer <HERMES_API_TOKEN>`.
 *   GET    /api/clicks?after_id=0&limit=100[&day=YYYY-MM-DD]  -> { items, next_after_id }   (oldest first)
 *   GET    /api/clicks?id=N                                    -> one press
 *   PATCH  /api/clicks?id=N   JSON { title?, summary?, action?, original_text?, original_status?, original_error?, note?, processed? }
 *   DELETE /api/clicks?id=N
 *   POST   /api/clicks?id=N&action=refetch                     -> fetches the original post text again
 */

function json(body: unknown, status = 200): Response {
    return Response.json(body, { status });
}

function idParam(url: URL): number | null {
    const id = Number(url.searchParams.get("id"));
    return Number.isInteger(id) && id > 0 ? id : null;
}

async function handle(request: Request): Promise<Response> {
    if (!bearerOk(request, "HERMES_API_TOKEN")) return json({ message: "Unauthorized" }, 401);
    const url = new URL(request.url);
    const id = idParam(url);
    try {
        if (request.method === "GET") {
            if (id) {
                const click = await getClick(id);
                return click ? json(click) : json({ message: "not found" }, 404);
            }
            const day = url.searchParams.get("day") ?? undefined;
            if (day && !/^\d{4}-\d{2}-\d{2}$/.test(day)) return json({ message: "day must be YYYY-MM-DD" }, 400);
            const items = await listClicks({ afterId: Number(url.searchParams.get("after_id")) || 0, limit: Number(url.searchParams.get("limit")) || 100, day });
            return json({ items, next_after_id: items.length > 0 ? items[items.length - 1].id : Number(url.searchParams.get("after_id")) || 0 });
        }
        if (!id) return json({ message: "id is required" }, 400);
        if (request.method === "PATCH") {
            const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
            if (!body || typeof body !== "object") return json({ message: "JSON body required" }, 400);
            const unknown = Object.keys(body).filter((key) => !(EDITABLE_FIELDS as readonly string[]).includes(key));
            if (unknown.length > 0) return json({ message: `not editable: ${unknown.join(", ")}`, editable: EDITABLE_FIELDS }, 400);
            const fields: ClickUpdate = {};
            for (const [key, value] of Object.entries(body)) {
                if (key === "processed") {
                    if (typeof value !== "boolean") return json({ message: "processed must be a boolean" }, 400);
                    fields.processed = value;
                    continue;
                }
                if (value !== null && typeof value !== "string") return json({ message: `${key} must be a string or null` }, 400);
                fields[key as Exclude<EditableField, "processed">] = value;
            }
            const click = await updateClick(id, fields);
            return click ? json(click) : json({ message: "not found" }, 404);
        }
        if (request.method === "DELETE") return (await deleteClick(id)) ? json({ deleted: id }) : json({ message: "not found" }, 404);
        if (request.method === "POST" && url.searchParams.get("action") === "refetch") {
            const click = await getClick(id);
            if (!click) return json({ message: "not found" }, 404);
            return json(await attachOriginal(id, click.source_ids));
        }
        return json({ message: "Method Not Allowed" }, 405);
    } catch (error) {
        console.error("[asist] clicks API failed:", error);
        return json({ message: error instanceof Error ? error.message : String(error) }, 500);
    }
}

export const GET = handle;
export const POST = handle;
export const PATCH = handle;
export const DELETE = handle;
