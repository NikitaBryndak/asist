import { describe, it, expect } from "vitest";
import { fitTeleprompter, parseNewsNumbers, TELEPROMPTER_MAX } from "../src/voice.js";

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

describe("parseNewsNumbers", () => {
    it("reads comma, space and semicolon separated numbers in the order typed", () => {
        expect(parseNewsNumbers("1,3,6,16", 20)).toEqual({ numbers: [1, 3, 6, 16], invalid: [] });
        expect(parseNewsNumbers("6; 1 3", 20)).toEqual({ numbers: [6, 1, 3], invalid: [] });
    });

    it("drops duplicates and reports numbers outside the digest", () => {
        expect(parseNewsNumbers("2, 2, 9, 0", 5)).toEqual({ numbers: [2], invalid: [9, 0] });
    });

    it("returns nothing for text without numbers", () => {
        expect(parseNewsNumbers("дякую", 5)).toEqual({ numbers: [], invalid: [] });
    });
});
