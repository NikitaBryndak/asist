/**
 * Digest recipients: TELEGRAM_CHAT_IDS (comma/space/newline separated chat ids).
 * TELEGRAM_CHAT_ID (single) is still accepted. The FIRST id is the owner and also gets failure notices.
 * Each person must have opened the bot once (/start), otherwise Telegram refuses to deliver.
 */
export function resolveRecipients(
    ids: string | undefined = process.env.TELEGRAM_CHAT_IDS,
    single: string | undefined = process.env.TELEGRAM_CHAT_ID,
): string[] {
    const out: string[] = [];
    for (const raw of `${ids ?? ""},${single ?? ""}`.split(/[,\s]+/).filter(Boolean)) {
        if (!/^-?\d{4,}$/.test(raw)) throw new Error(`Invalid Telegram chat id "${raw}" (expected a number)`);
        if (!out.includes(raw)) out.push(raw);
    }
    if (out.length === 0) throw new Error("TELEGRAM_CHAT_IDS is not configured");
    return out;
}
