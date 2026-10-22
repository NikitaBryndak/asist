import { GoogleGenerativeAI, SchemaType, type Schema } from "@google/generative-ai";
import type { DigestNewsItem } from "./digest.js";

/**
 * Voice reply: the director sends a voice note naming a news number from today's digest.
 * Gemini hears the number; a second call turns that news item into a short teleprompter text.
 */

const MODEL = "gemini-2.5-flash";
const CALL_TIMEOUT_MS = 60_000;
export const TELEPROMPTER_MAX = 180;

/** Parses typed news numbers ("1,3,6,16", "1 3; 6") into a deduped list in the order typed, plus numbers outside 1..newsCount. */
export function parseNewsNumbers(text: string, newsCount: number): { numbers: number[]; invalid: number[] } {
    const numbers: number[] = [];
    const invalid: number[] = [];
    for (const token of text.split(/\D+/).filter(Boolean)) {
        const n = Number(token);
        if (n < 1 || n > newsCount) {
            if (!invalid.includes(n)) invalid.push(n);
        } else if (!numbers.includes(n)) {
            numbers.push(n);
        }
    }
    return { numbers, invalid };
}

const NUMBER_SCHEMA: Schema = {
    type: SchemaType.OBJECT,
    properties: { number: { type: SchemaType.INTEGER, nullable: true } },
    required: ["number"],
};

const TELEPROMPTER_SCHEMA: Schema = {
    type: SchemaType.OBJECT,
    properties: { text: { type: SchemaType.STRING } },
    required: ["text"],
};

type Part = { text: string } | { inlineData: { mimeType: string; data: string } };

async function generate(parts: Part[], schema: Schema): Promise<unknown> {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) throw new Error("GEMINI_API_KEY is not configured");
    const model = new GoogleGenerativeAI(apiKey).getGenerativeModel({
        model: MODEL,
        generationConfig: { responseMimeType: "application/json", responseSchema: schema, temperature: 0.2 },
    });
    const result = await model.generateContent(parts, { signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
    return JSON.parse(result.response.text());
}

/** Returns the news number (1-based) the director named in the voice note, or null if none is clear. */
export async function pickNewsNumber(audio: Uint8Array, mimeType: string, newsCount: number): Promise<number | null> {
    const parts: Part[] = [
        { inlineData: { mimeType, data: Buffer.from(audio).toString("base64") } },
        {
            text: `Це голосове повідомлення директора турагентства українською. Вона називає номер новини зі щоденного дайджесту (від 1 до ${newsCount}). Поверни JSON з полем "number": ціле число, яке вона назвала, або null, якщо номер не прозвучав чи не є в діапазоні.`,
        },
    ];
    const raw = (await generate(parts, NUMBER_SCHEMA)) as { number?: unknown };
    const n = raw.number;
    return typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= newsCount ? n : null;
}

/** Cuts text to at most `max` characters, at a sentence end when one fits, otherwise at a word boundary. */
export function fitTeleprompter(text: string, max: number = TELEPROMPTER_MAX): string {
    const clean = text.replace(/\s+/g, " ").trim();
    if (clean.length <= max) return clean;
    const window = clean.slice(0, max);
    const sentenceEnd = Math.max(window.lastIndexOf("."), window.lastIndexOf("!"), window.lastIndexOf("?"));
    if (sentenceEnd >= max / 2) return window.slice(0, sentenceEnd + 1);
    const wordEnd = window.lastIndexOf(" ");
    return (wordEnd > 0 ? window.slice(0, wordEnd) : window).replace(/[,;:\s]+$/, "");
}

/** Short Ukrainian teleprompter text (at most TELEPROMPTER_MAX characters) about one news item. */
export async function makeTeleprompter(item: DigestNewsItem): Promise<string> {
    const source = `${item.title}. ${item.summary}${item.action ? ` Що робити: ${item.action}` : ""}`;
    const prompt = `Напиши текст для телесуфлера директора турагентства українською: 1-2 речення, до ${TELEPROMPTER_MAX} символів, лише факти з тексту нижче, без вигаданих цифр, без посилань і markdown.\n\nНовина: ${source}`;
    const raw = (await generate([{ text: prompt }], TELEPROMPTER_SCHEMA)) as { text?: unknown };
    if (typeof raw.text !== "string" || !raw.text.trim()) throw new Error("Gemini returned empty teleprompter text");
    return fitTeleprompter(raw.text);
}
