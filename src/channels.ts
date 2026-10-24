import { normalizeChannelUsername } from "./scrape.js";

/** Public Telegram channels to digest. Edit this list (or set DIGEST_CHANNELS) to change sources. */
export const DEFAULT_CHANNELS = [
    "aristeyatour",
    "travelon_pro",
    "SIESTA_travel",
    "anextourukraineofficial",
    "tickets_ua",
    "dynamictravelservices",
    "kompasukraine",
    "joinupfm",
    "tat_daily",
    "aviafromaristeyatour",
    "SkyUpAgents",
    "SkyUpAirlines",
    "tour_company_center",
    "galleryoftravel",
    "cruise_ukraine",
    "toursecta",
] as const;

/** Channels from DIGEST_CHANNELS (comma/newline separated) when set, else the defaults. Invalid entries throw. */
export function resolveChannels(env: string | undefined = process.env.DIGEST_CHANNELS): string[] {
    if (!env?.trim()) return [...DEFAULT_CHANNELS];
    const channels: string[] = [];
    for (const raw of env.split(/[,\n]+/).map((s) => s.trim()).filter(Boolean)) {
        const username = normalizeChannelUsername(raw);
        if (!username) throw new Error(`DIGEST_CHANNELS: invalid channel "${raw}"`);
        if (!channels.some((c) => c.toLowerCase() === username.toLowerCase())) channels.push(username);
    }
    if (channels.length === 0) throw new Error("DIGEST_CHANNELS is empty");
    return channels;
}
