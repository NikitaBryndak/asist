import { get, put } from "@vercel/blob";

/**
 * Per-recipient digest delivery mode, kept as one small JSON blob per chat in the private Blob store.
 * "voice" = audio digest plus the text with links; "text" = text only, and no TTS call is made when nobody wants voice.
 * Storage failures never break delivery: reads fall back to DIGEST_MODE, writes are reported to the chat.
 */

export type DigestMode = "voice" | "text";
export const DEFAULT_MODE: DigestMode = "voice";

export function parseMode(value: unknown): DigestMode | null {
    return value === "voice" || value === "text" ? value : null;
}

/** Mode for recipients without a saved preference; an unset or unknown DIGEST_MODE means voice. */
export function defaultMode(env: string | undefined = process.env.DIGEST_MODE): DigestMode {
    return parseMode(env?.trim().toLowerCase()) ?? DEFAULT_MODE;
}

function pathname(chatId: string): string {
    return `prefs/${encodeURIComponent(chatId)}.json`;
}

/** Saved mode for one chat, or the environment default if there is none (or the store is unreachable). */
export async function getMode(chatId: string): Promise<DigestMode> {
    try {
        const result = await get(pathname(chatId), { access: "private" });
        if (!result || result.statusCode !== 200) return defaultMode();
        const raw = JSON.parse(await new Response(result.stream).text()) as { mode?: unknown };
        return parseMode(raw?.mode) ?? defaultMode();
    } catch (error) {
        console.error(`[asist] reading mode for ${chatId} failed, using default:`, error instanceof Error ? error.message : error);
        return defaultMode();
    }
}

export async function getModes(chatIds: string[]): Promise<Map<string, DigestMode>> {
    const pairs = await Promise.all(chatIds.map(async (chatId) => [chatId, await getMode(chatId)] as const));
    return new Map(pairs);
}

/** Persists a chat's mode; throws so the caller can tell the person the switch did not stick. */
export async function setMode(chatId: string, mode: DigestMode): Promise<void> {
    await put(pathname(chatId), JSON.stringify({ mode }), {
        access: "private",
        contentType: "application/json",
        addRandomSuffix: false,
        allowOverwrite: true,
    });
}

export type ModeCommand = { kind: "set"; mode: DigestMode } | { kind: "show" };

/** Bot commands that switch or report delivery mode: /voice, /text, /mode, /start (with an optional @bot name). */
export function parseModeCommand(text: string | undefined): ModeCommand | null {
    const token = text?.trim().split(/\s+/)[0]?.toLowerCase();
    if (!token?.startsWith("/")) return null;
    const command = token.slice(1).split("@")[0];
    if (command === "voice") return { kind: "set", mode: "voice" };
    if (command === "text") return { kind: "set", mode: "text" };
    if (command === "mode" || command === "start") return { kind: "show" };
    return null;
}

export function modeLabel(mode: DigestMode): string {
    return mode === "voice" ? "голосом і текстом" : "лише текстом, без аудіо";
}
