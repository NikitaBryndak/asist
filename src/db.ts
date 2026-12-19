import { neon } from "@neondatabase/serverless";
import type { NewsLink } from "./digest.js";

/**
 * ✅ presses ("yes clicks") in Neon Postgres. One row per person and digest item: pressing ✅ again on the same
 * item changes nothing. The row keeps the digest's summary and the original post text fetched from the item's
 * links. Connection: DATABASE_URL (set by the Vercel Neon integration; POSTGRES_URL is accepted too).
 */

export type OriginalStatus = "pending" | "ok" | "partial" | "failed";

export interface YesClick {
    id: number;
    digest_day: string;
    item_key: string;
    item_kind: string;
    item_number: number | null;
    importance: string | null;
    chat_id: string;
    user_id: string;
    user_name: string;
    title: string;
    summary: string;
    action: string;
    links: NewsLink[];
    source_ids: string[];
    original_text: string | null;
    original_status: OriginalStatus;
    original_error: string | null;
    note: string | null;
    processed: boolean;
    clicked_at: string;
    updated_at: string;
}

export interface NewYesClick {
    digestDay: string;
    itemKey: string;
    itemKind: string;
    itemNumber?: number;
    importance?: string;
    chatId: string;
    userId: string;
    userName: string;
    title: string;
    summary: string;
    action: string;
    links: NewsLink[];
    sourceIds: string[];
}

/** Fields the Hermes API may change. */
export const EDITABLE_FIELDS = ["title", "summary", "action", "original_text", "original_status", "original_error", "note", "processed"] as const;
export type EditableField = (typeof EDITABLE_FIELDS)[number];
export type ClickUpdate = Partial<Record<Exclude<EditableField, "processed">, string | null>> & { processed?: boolean };

type Sql = ReturnType<typeof neon>;
let client: Sql | null = null;
let schema: Promise<void> | null = null;

function sql(): Sql {
    const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
    if (!url) throw new Error("DATABASE_URL is not configured (connect a Neon database to the Vercel project)");
    client ??= neon(url);
    return client;
}

const SCHEMA = [
    `CREATE TABLE IF NOT EXISTS yes_clicks (
        id BIGSERIAL PRIMARY KEY,
        digest_day TEXT NOT NULL,
        item_key TEXT NOT NULL,
        item_kind TEXT NOT NULL,
        item_number INTEGER,
        importance TEXT,
        chat_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        user_name TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        action TEXT NOT NULL DEFAULT '',
        links JSONB NOT NULL DEFAULT '[]',
        source_ids JSONB NOT NULL DEFAULT '[]',
        original_text TEXT,
        original_status TEXT NOT NULL DEFAULT 'pending',
        original_error TEXT,
        note TEXT,
        processed BOOLEAN NOT NULL DEFAULT FALSE,
        clicked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (digest_day, item_key, user_id)
    )`,
    `ALTER TABLE yes_clicks ADD COLUMN IF NOT EXISTS processed BOOLEAN NOT NULL DEFAULT FALSE`,
    `CREATE INDEX IF NOT EXISTS yes_clicks_clicked_at ON yes_clicks (clicked_at)`,
];

/** Creates and migrates the table once per function instance (idempotent). */
export function ensureSchema(): Promise<void> {
    schema ??= (async () => {
        for (const statement of SCHEMA) await sql().query(statement);
    })().catch((error: unknown) => {
        schema = null;
        throw error;
    });
    return schema;
}

const COLUMNS = `id::int AS id, digest_day, item_key, item_kind, item_number, importance, chat_id, user_id, user_name, title, summary, action,
    links, source_ids, original_text, original_status, original_error, note, processed, clicked_at, updated_at`;

async function rows(query: string, params: unknown[] = []): Promise<YesClick[]> {
    await ensureSchema();
    return (await sql().query(query, params)) as YesClick[];
}

/** Saves a press; `created` is false when this person already saved this item. */
export async function insertClick(click: NewYesClick): Promise<{ id: number; created: boolean }> {
    const inserted = await rows(
        `INSERT INTO yes_clicks (digest_day, item_key, item_kind, item_number, importance, chat_id, user_id, user_name, title, summary, action, links, source_ids)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13::jsonb)
         ON CONFLICT (digest_day, item_key, user_id) DO NOTHING
         RETURNING ${COLUMNS}`,
        [
            click.digestDay,
            click.itemKey,
            click.itemKind,
            click.itemNumber ?? null,
            click.importance ?? null,
            click.chatId,
            click.userId,
            click.userName,
            click.title,
            click.summary,
            click.action,
            JSON.stringify(click.links),
            JSON.stringify(click.sourceIds),
        ],
    );
    if (inserted[0]) return { id: inserted[0].id, created: true };
    const existing = await rows(`SELECT ${COLUMNS} FROM yes_clicks WHERE digest_day = $1 AND item_key = $2 AND user_id = $3`, [click.digestDay, click.itemKey, click.userId]);
    if (!existing[0]) throw new Error("press was neither inserted nor found");
    return { id: existing[0].id, created: false };
}

export async function getClick(id: number): Promise<YesClick | null> {
    return (await rows(`SELECT ${COLUMNS} FROM yes_clicks WHERE id = $1`, [id]))[0] ?? null;
}

/** Newest-last page of presses with id > afterId (for incremental sync), optionally for one digest day. */
export async function listClicks(options: { afterId?: number; day?: string; limit?: number } = {}): Promise<YesClick[]> {
    const limit = Math.min(Math.max(1, options.limit ?? 100), 500);
    const params: unknown[] = [options.afterId ?? 0];
    let where = "id > $1";
    if (options.day) {
        params.push(options.day);
        where += ` AND digest_day = $${params.length}`;
    }
    params.push(limit);
    return rows(`SELECT ${COLUMNS} FROM yes_clicks WHERE ${where} ORDER BY id ASC LIMIT $${params.length}`, params);
}

/** Changes the given editable fields; returns the updated row or null when it does not exist. */
export async function updateClick(id: number, fields: ClickUpdate): Promise<YesClick | null> {
    const entries = Object.entries(fields).filter(([key]) => (EDITABLE_FIELDS as readonly string[]).includes(key));
    if (entries.length === 0) return getClick(id);
    const sets = entries.map(([key], i) => `${key} = $${i + 2}`).join(", ");
    return (await rows(`UPDATE yes_clicks SET ${sets}, updated_at = now() WHERE id = $1 RETURNING ${COLUMNS}`, [id, ...entries.map(([, v]) => v)]))[0] ?? null;
}

export async function deleteClick(id: number): Promise<boolean> {
    return (await rows(`DELETE FROM yes_clicks WHERE id = $1 RETURNING ${COLUMNS}`, [id])).length > 0;
}
