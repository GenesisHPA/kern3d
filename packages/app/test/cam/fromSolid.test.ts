// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { describe, expect, test } from "@rstest/core";
import { defaultTools } from "../../src/cam/camTools";
import { circleOf, jobFromSolid, readSolid, type SolidMesh } from "../../src/cam/fromSolid";
import { ringArea } from "../../src/cam/offset";
import { operationMoves } from "../../src/cam/toolpath";

/** A mesh of flat rectangles: [x0, y0, x1, y1, z, up?] each its own face. */
function mesh(rects: [number, number, number, number, number, boolean][]): SolidMesh {
    const position: number[] = [];
    const index: number[] = [];
    const faces: { start: number; count: number }[] = [];
    for (const [x0, y0, x1, y1, z, up] of rects) {
        const b = position.length / 3;
        position.push(x0, y0, z, x1, y0, z, x1, y1, z, x0, y1, z);
        const start = index.length;
        if (up) index.push(b, b + 1, b + 2, b, b + 2, b + 3);
        else index.push(b, b + 2, b + 1, b, b + 3, b + 2);
        faces.push({ start, count: 6 });
    }
    return { position, index, faces };
}

// a plate 60×40×10 (top at z 10), a pocket 30×20 to z 6, inside it a pocket 10×10 to z 3
const plate = mesh([
    // the top: the frame round the pocket
    [0, 0, 60, 10, 10, true],
    [0, 30, 60, 40, 10, true],
    [0, 10, 15, 30, 10, true],
    [45, 10, 60, 30, 10, true],
    // the pocket's floor round the deeper one
    [15, 10, 45, 15, 6, true],
    [15, 25, 45, 30, 6, true],
    [15, 15, 25, 25, 6, true],
    [35, 15, 45, 25, 6, true],
    // the deeper floor
    [25, 15, 35, 25, 3, true],
    // the bottom
    [0, 0, 60, 40, 0, false],
]);

describe("a part read from a solid", () => {
    test("levels: the floors below the top, each with all that is lower", () => {
        const r = readSolid(plate)!;
        expect(r.max[2]).toBe(10);
        expect(r.min[2]).toBe(0);
        expect(r.levels.map((l) => l.z)).toEqual([6, 3]);
        const area = (rings: { x: number; y: number }[][]) => rings.reduce((s, x) => s + ringArea(x), 0);
        expect(area(r.levels[0].region)).toBeCloseTo(600, 1); // 30×20
        expect(area(r.levels[1].region)).toBeCloseTo(100, 1); // 10×10
        expect(area(r.outline)).toBeCloseTo(2400, 1);
        expect(r.holes).toHaveLength(0);
        expect(r.other).toBe(0);
    });

    test("the job: a pocket per level from the one above, the outline cut out", () => {
        const tools = defaultTools();
        const j = jobFromSolid(readSolid(plate)!, tools);
        expect(j.stock.bottom).toBe(-10);
        const [p1, p2, cut] = j.operations;
        expect(p1.kind).toBe("pocket");
        expect(p1.depth).toBeCloseTo(4, 6);
        expect(p1.startDepth).toBeUndefined();
        expect(p2.depth).toBeCloseTo(7, 6);
        expect(p2.startDepth).toBeCloseTo(4, 6);
        expect(cut.kind).toBe("profile");
        expect(cut.side).toBe("outside");
        expect(cut.depth).toBeCloseTo(10.3, 6);
        // the second pocket cuts nothing above −4: it starts where the first one ended
        const tool = tools.find((t) => t.id === p2.toolId)!;
        const moves = operationMoves({ ...p2, id: "x" }, tool, { safeZ: 5, clearance: 1 });
        const cutting = moves.filter((m) => m.type !== "rapid");
        expect(Math.max(...cutting.map((m) => m.z))).toBeLessThanOrEqual(-4 + 1e-6);
        expect(Math.min(...cutting.map((m) => m.z))).toBeCloseTo(-7, 6);
    });

    test("a circle is known with its size", () => {
        const ring = Array.from({ length: 32 }, (_, i) => ({
            x: 5 + 1.5 * Math.cos((i / 32) * Math.PI * 2),
            y: 7 + 1.5 * Math.sin((i / 32) * Math.PI * 2),
        }));
        const c = circleOf(ring)!;
        expect(c.d).toBeCloseTo(3, 3);
        expect(c.x).toBeCloseTo(5, 6);
    });
});
