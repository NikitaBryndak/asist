import { describe, it, expect } from "vitest";
import { fitTeleprompter, TELEPROMPTER_MAX } from "../src/voice.js";

describe("fitTeleprompter", () => {
    it("keeps text that already fits, with whitespace collapsed", () => {
        expect(fitTeleprompter("Рейси   з Варшави\nзнову відкрито.")).toBe("Рейси з Варшави знову відкрито.");
    });

    it("never exceeds the teleprompter limit and cuts at the last full sentence that fits", () => {
        const first = "Перше речення про рейси до Єгипту з Києва.";
        const text = `${first} ${"Друге речення з деталями. ".repeat(10)}`;
        const out = fitTeleprompter(text);
        expect(out.length).toBeLessThanOrEqual(TELEPROMPTER_MAX);
        expect(out.endsWith(".")).toBe(true);
        expect(out.startsWith(first)).toBe(true);
    });

    it("cuts at a word boundary when there is no sentence end", () => {
        const out = fitTeleprompter("слово ".repeat(100));
        expect(out.length).toBeLessThanOrEqual(TELEPROMPTER_MAX);
        expect(out.endsWith("слово")).toBe(true);
    });
});
