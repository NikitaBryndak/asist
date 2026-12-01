/**
 * Whether the digest is also spoken (Google Cloud TTS, see src/tts.ts).
 * Off unless DIGEST_AUDIO is explicitly enabled, so a run that does not set it delivers text only.
 */
const TRUTHY: Record<string, true> = { "1": true, true: true, yes: true, on: true };

export function isAudioEnabled(env: string | undefined = process.env.DIGEST_AUDIO): boolean {
    return Boolean(TRUTHY[env?.trim().toLowerCase() ?? ""]);
}
