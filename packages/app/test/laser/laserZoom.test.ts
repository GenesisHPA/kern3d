// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { describe, expect, test } from "@rstest/core";
import {
    fitBounds,
    gridSteps,
    isSmallDrawing,
    limitFactor,
    MIN_SPAN,
    PinchTracker,
    rulerStep,
    visibleBounds,
    ZoomBar,
    zoomBox,
    zoomPercent,
} from "../../src/laser/laserZoom";

const bed = { minX: -55, minY: -55, maxX: 55, maxY: 55 };

describe("laser view zoom", () => {
    test("zooming keeps the point under the cursor in place", () => {
        const box = { x: -100, y: -80, w: 200, h: 160 };
        const p = { x: 30, y: -10 };
        const z = zoomBox(box, p, 0.5);
        expect(z.w).toBeCloseTo(100, 9);
        expect(z.h).toBeCloseTo(80, 9);
        // the same share of the view on each side of p
        expect((p.x - z.x) / z.w).toBeCloseTo((p.x - box.x) / box.w, 9);
        expect((p.y - z.y) / z.h).toBeCloseTo((p.y - box.y) / box.h, 9);
    });

    test("zoom is limited both ways", () => {
        const box = { x: 0, y: 0, w: 1, h: 0.8 };
        expect(0.8 * limitFactor(box, 0.01, 110)).toBeCloseTo(MIN_SPAN, 9);
        const far = { x: 0, y: 0, w: 800, h: 800 };
        expect(800 * limitFactor(far, 10, 110)).toBeCloseTo(880, 9);
        expect(limitFactor(far, 0.5, 110)).toBe(0.5);
    });

    test("a fitted drawing fills the view with its margin, centred, the view's aspect kept", () => {
        const drawing = { minX: 10, minY: 20, maxX: 14, maxY: 22 };
        const box = fitBounds(drawing, 2, 0.1);
        expect(box.w / box.h).toBeCloseTo(2, 9);
        // the wider side decides: 4 mm + 10 % each side
        expect(box.w).toBeCloseTo(4.8, 9);
        const v = visibleBounds(box);
        expect((v.minX + v.maxX) / 2).toBeCloseTo(12, 9);
        expect((v.minY + v.maxY) / 2).toBeCloseTo(21, 9);
        expect(v.minY).toBeLessThan(20);
        expect(v.maxY).toBeGreaterThan(22);
    });

    test("a tall drawing: the height decides", () => {
        const box = fitBounds({ minX: 0, minY: 0, maxX: 1, maxY: 10 }, 1.5, 0);
        expect(box.h).toBeCloseTo(10, 9);
        expect(box.w).toBeCloseTo(15, 9);
    });

    test("a drawing is small when it takes a quarter of the bed or less both ways", () => {
        expect(isSmallDrawing({ minX: 0, minY: 0, maxX: 20, maxY: 10 }, bed)).toBe(true);
        expect(isSmallDrawing({ minX: 0, minY: 0, maxX: 60, maxY: 10 }, bed)).toBe(false);
        expect(isSmallDrawing({ minX: 1, minY: 1, maxX: -1, maxY: -1 }, bed)).toBe(false);
    });

    test.each([
        // the whole bed on a 700 px area: the usual 10 / 50 mm
        [0.3, 10, 50],
        [0.05, 2, 10],
        [0.1, 5, 10],
        [0.02, 0.5, 1],
        [0.005, 0.2, 1],
        [0.001, 0.1, 0.5],
        [3, 10, 50],
    ])("grid at %f mm/px: %f mm, major %f mm", (px, minor, major) => {
        expect(gridSteps(px)).toEqual({ minor, major });
    });

    test("ruler figures never crowd: at least 46 px apart, on a 1-2-5 step", () => {
        for (const px of [0.005, 0.03, 0.2, 0.7, 2]) {
            const { major } = gridSteps(px);
            const step = rulerStep(major, px);
            expect(step / px).toBeGreaterThanOrEqual(46);
            const mantissa = step / 10 ** Math.floor(Math.log10(step) + 1e-9);
            expect([1, 2, 2.5, 5].some((m) => Math.abs(m - mantissa) < 1e-6)).toBe(true);
        }
    });

    test("the scale reads against the whole bed", () => {
        expect(zoomPercent(120, 120)).toBe("100 %");
        expect(zoomPercent(120, 48)).toBe("250 %");
        expect(zoomPercent(120, 10)).toBe("1200 %");
        expect(zoomPercent(120, 400)).toBe("30 %");
    });
});

describe("pinch", () => {
    test("two fingers apart zoom in round their midpoint; one finger alone does nothing", () => {
        const pinch = new PinchTracker();
        expect(pinch.down(1, { x: 100, y: 100 })).toBe(false);
        expect(pinch.move(1, { x: 110, y: 100 })).toBeUndefined();
        expect(pinch.down(2, { x: 200, y: 100 })).toBe(true);
        expect(pinch.active).toBe(true);
        const step = pinch.move(2, { x: 310, y: 100 });
        expect(step).not.toBeUndefined();
        // 90 px apart → 200 px apart: the view 0.45 as wide
        expect(step!.factor).toBeCloseTo(0.45, 9);
        expect(step!.mid).toEqual({ x: 210, y: 100 });
        expect(step!.dx).toBeCloseTo(55, 9);
        pinch.up(2);
        expect(pinch.active).toBe(true);
        expect(pinch.move(1, { x: 0, y: 0 })).toBeUndefined();
        pinch.up(1);
        expect(pinch.active).toBe(false);
        expect(pinch.count).toBe(0);
    });
});

describe("zoom bar", () => {
    test("its buttons run the view's actions and show the scale", () => {
        const calls: string[] = [];
        const bar = new ZoomBar({
            zoomIn: () => calls.push("in"),
            zoomOut: () => calls.push("out"),
            fitDrawing: () => calls.push("drawing"),
            fitAll: () => calls.push("all"),
        });
        const buttons = [...bar.element.querySelectorAll("button")];
        expect(buttons).toHaveLength(4);
        for (const b of buttons) b.click();
        expect(calls).toEqual(["in", "out", "drawing", "all"]);
        for (const b of buttons) expect(b.getAttribute("aria-label")).not.toBe("");
        bar.show("250 %");
        expect(bar.element.textContent).toContain("250 %");
    });
});
