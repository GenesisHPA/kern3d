// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    ANGLE_UNITS,
    EMPTY_SCOPE,
    evaluateExpression,
    LENGTH_UNITS,
    normalizeUnitInput,
    parseNumberWithUnit,
    resolveUnitSpec,
} from "../src/parameters";
import { parseFieldText } from "../src/snap/dimensionFields";

describe("unit suffixes on typed numbers", () => {
    test.each([
        ["12", 12],
        ["10 mm", 10],
        ["10мм", 10],
        ["1 см", 10],
        ["1in", 25.4],
        ["2 in", 50.8],
        ['2"', 50.8],
        ["2 ″", 50.8],
        ["3 дюйма", 76.2],
        ["1 дюйм", 25.4],
        ["0.5 inch", 12.7],
        ["-1in", -25.4],
        ["45°", 45],
        ["30 deg", 30],
    ])("%s → %d", (text, expected) => {
        expect(parseNumberWithUnit(text)).toBeCloseTo(expected, 9);
    });

    test.each(["", "in", "2 inner", "2 in 3", "2 km", "abc"])("%j is not a number", (text) => {
        expect(parseNumberWithUnit(text)).toBeNaN();
    });

    test("comma input keeps its shape, every token in millimetres", () => {
        expect(normalizeUnitInput("2in,1in")).toBe("50.8,25.4");
        expect(normalizeUnitInput("#10mm,1in,0")).toBe("#10,25.4,0");
        expect(normalizeUnitInput("60,40")).toBe("60,40");
        expect(normalizeUnitInput("0.1in")).toBe("2.54");
        // not a number at all: left for the reader's own error
        expect(normalizeUnitInput("x,1in")).toBe("x,25.4");
    });

    test("the on-canvas dimension fields read suffixes too", () => {
        expect(parseFieldText("1in")).toBeCloseTo(25.4, 9);
        expect(parseFieldText("#40 мм")).toBe(40);
        expect(parseFieldText("1 parsec")).toBeNaN();
    });
});

describe("unit suffixes in expressions", () => {
    test("a suffixed literal is a length in millimetres", () => {
        const value = evaluateExpression("1 in + 10 mm", EMPTY_SCOPE).value;
        expect(value.value).toBeCloseTo(35.4, 9);
        expect(value.unit).toEqual(LENGTH_UNITS);
    });

    test("a parenthesized fraction takes the unit after it", () => {
        expect(evaluateExpression('(1/2)"', EMPTY_SCOPE).value.value).toBeCloseTo(12.7, 9);
    });

    test("a length field accepts inches, an angle field refuses them", () => {
        expect(resolveUnitSpec("2 in", EMPTY_SCOPE, LENGTH_UNITS).value).toBeCloseTo(50.8, 9);
        expect(resolveUnitSpec("90°", EMPTY_SCOPE, ANGLE_UNITS).value).toBe(90);
        expect(resolveUnitSpec("2 in", EMPTY_SCOPE, ANGLE_UNITS).isOk).toBe(false);
    });

    test("a variable keeps its own unit: a suffix after it is not a conversion", () => {
        const scope = new Map([["w", { value: 10, unit: LENGTH_UNITS }]]);
        expect(evaluateExpression("w in", scope).isOk).toBe(false);
        expect(evaluateExpression("w * 2", scope).value.value).toBe(20);
    });
});
