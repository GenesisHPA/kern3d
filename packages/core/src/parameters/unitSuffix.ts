// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

/**
 * Units typed after a number: `25.4 mm`, `1in`, `2"`, `3 дюйма`, `45°`. The model keeps
 * millimetres and degrees, so a suffix is only ever a conversion at the moment of typing —
 * `1 in` is 25.4 wherever a length goes, and nothing about the document changes.
 */

/** Millimetres per unit, by every spelling accepted (compared lower-cased). */
const LENGTH_FACTORS: ReadonlyMap<string, number> = new Map([
    ["mm", 1],
    ["мм", 1],
    ["cm", 10],
    ["см", 10],
    ["in", 25.4],
    ["inch", 25.4],
    ["inches", 25.4],
    ["дюйм", 25.4],
    ["дюйма", 25.4],
    ["дюймов", 25.4],
    ['"', 25.4],
    ["″", 25.4],
]);

/** Degrees per unit. */
const ANGLE_FACTORS: ReadonlyMap<string, number> = new Map([
    ["°", 1],
    ["deg", 1],
    ["град", 1],
]);

export type QuantityKind = "length" | "angle";

export interface UnitSuffix {
    /** What the number is multiplied by: millimetres or degrees per unit. */
    readonly factor: number;
    readonly kind: QuantityKind;
    /** How many characters of the source the suffix took, spaces before it included. */
    readonly length: number;
}

/**
 * The unit written at the start of `rest` (after optional spaces), or undefined. A word unit
 * must end there — `2 inner` is not `2 in` followed by `ner` — while `"`, `″` and `°` are
 * marks and need no boundary.
 */
export function readUnitSuffix(rest: string): UnitSuffix | undefined {
    const match = /^(\s*)("|″|°|[A-Za-zА-Яа-яЁё]+)/.exec(rest);
    if (match === null) return undefined;
    const word = match[2].toLowerCase();
    const length = match[0].length;
    const lengthFactor = LENGTH_FACTORS.get(word);
    if (lengthFactor !== undefined) return { factor: lengthFactor, kind: "length", length };
    const angleFactor = ANGLE_FACTORS.get(word);
    if (angleFactor !== undefined) return { factor: angleFactor, kind: "angle", length };
    return undefined;
}

const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/;

/**
 * One typed number, with or without a unit, in millimetres or degrees: `1in` → 25.4,
 * `10 мм` → 10, `12` → 12. NaN for anything else — what `Number(text)` answered before, so
 * a caller's own "not a number" path is unchanged.
 */
export function parseNumberWithUnit(text: string): number {
    const trimmed = text.trim();
    const number = NUMBER.exec(trimmed);
    if (number === null) return Number.NaN;
    const value = Number(number[0]);
    const rest = trimmed.slice(number[0].length);
    if (rest.trim() === "") return value;
    const suffix = readUnitSuffix(rest);
    if (suffix === undefined || rest.slice(suffix.length).trim() !== "") return Number.NaN;
    return value * suffix.factor;
}

/**
 * A comma-separated input (`60,40`, `#10,20,0`, `2in, 1in`) with each unit-suffixed number
 * written out in millimetres/degrees, for the readers that split on commas and take plain
 * numbers. Tokens without a unit, and tokens that are not numbers at all, pass through as
 * they were — the reader's own validation reports those.
 */
export function normalizeUnitInput(text: string): string {
    const absolute = text.startsWith("#");
    const body = absolute ? text.slice(1) : text;
    const tokens = body.split(",").map((token) => {
        if (Number.isFinite(Number(token)) && token.trim() !== "") return token;
        const value = parseNumberWithUnit(token);
        return Number.isFinite(value) ? String(roundTyped(value)) : token;
    });
    return (absolute ? "#" : "") + tokens.join(",");
}

/** Drops the float noise a conversion adds (0.1 in → 2.5400000000000005). */
function roundTyped(value: number): number {
    return Math.round(value * 1e9) / 1e9;
}
