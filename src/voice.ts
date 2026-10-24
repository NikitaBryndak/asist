import { GoogleGenerativeAI, SchemaType, type Schema } from "@google/generative-ai";
import type { DigestNewsItem } from "./digest.js";

/**
 * Text replies: the director types news numbers ("1 2 5 19") from today's digest.
 * Gemini turns each named item into a short teleprompter text. Voice notes are not processed.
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

const TELEPROMPTER_SCHEMA: Schema = {
    type: SchemaType.OBJECT,
    properties: { text: { type: SchemaType.STRING } },
    required: ["text"],
};

async function generate(prompt: string, schema: Schema): Promise<unknown> {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) throw new Error("GEMINI_API_KEY is not configured");
    const model = new GoogleGenerativeAI(apiKey).getGenerativeModel({
        model: MODEL,
        generationConfig: { responseMimeType: "application/json", responseSchema: schema, temperature: 0.2 },
    });
    const result = await model.generateContent(prompt, { signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
    return JSON.parse(result.response.text());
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
    const raw = (await generate(prompt, TELEPROMPTER_SCHEMA)) as { text?: unknown };
    if (typeof raw.text !== "string" || !raw.text.trim()) throw new Error("Gemini returned empty teleprompter text");
    return fitTeleprompter(raw.text);
}
