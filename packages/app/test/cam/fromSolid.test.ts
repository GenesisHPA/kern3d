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

    test("the job in the shop's order: all roughing, then finishing, the outline cut out last", () => {
        // the 6 mm cutter alone: the order, not the choice of cutters, is what is tested here
        const tools = defaultTools().filter((t) => t.kind === "flat" && t.diameter === 6);
        const j = jobFromSolid(readSolid(plate)!, tools, 8, { face: 0 });
        expect(j.stock.bottom).toBe(-10);
        const ops = j.operations;
        expect(ops.map((o) => `${o.kind}${o.finishOnly ? "+f" : ""}`)).toEqual([
            "pocket",
            "pocket",
            "pocket+f",
            "pocket+f",
            "profile",
        ]);
        const [r1, r2, f1, f2, cut] = ops;
        // the roughing stops 0.2 short of each floor; the deeper level starts where the first ended
        expect(r1.depth).toBeCloseTo(3.8, 6);
        expect(r1.startDepth).toBeUndefined();
        expect(r2.depth).toBeCloseTo(6.8, 6);
        expect(r2.startDepth).toBeCloseTo(4, 6);
        expect(f1.depth).toBeCloseTo(4, 6);
        expect(f2.depth).toBeCloseTo(7, 6);
        expect(cut.side).toBe("outside");
        expect(cut.depth).toBeCloseTo(10.3, 6);
        // the second roughing cuts nothing above −4: it starts where the first one ended
        const tool = tools.find((t) => t.id === r2.toolId)!;
        const h = { safeZ: 5, clearance: 1 };
        const cutting = operationMoves({ ...r2, id: "x" }, tool, h).filter((m) => m.type !== "rapid");
        expect(Math.max(...cutting.map((m) => m.z))).toBeLessThanOrEqual(-4 + 1e-6);
        expect(Math.min(...cutting.map((m) => m.z))).toBeCloseTo(-6.8, 6);
        // the finishing only finishes: nothing above the roughing's floor but the wall passes
        const fin = operationMoves({ ...f2, id: "y" }, tool, h).filter((m) => m.type !== "rapid");
        expect(Math.min(...fin.map((m) => m.z))).toBeCloseTo(-7, 6);
        expect(fin.length).toBeLessThan(cutting.length);
    });

    test("adaptive roughing by default, rings when turned off: the pockets' roughing only, the finishing as before", () => {
        const tools = defaultTools().filter((t) => t.kind === "flat" && t.diameter === 6);
        const rings = jobFromSolid(readSolid(plate)!, tools, 8, { face: 0, adaptive: false });
        const j = jobFromSolid(readSolid(plate)!, tools, 8, { face: 0 });
        expect(rings.operations.some((o) => o.adaptive)).toBe(false);
        expect(j.operations.map((o) => o.adaptive === true)).toEqual([true, true, false, false, false]);
        // the same job otherwise
        expect(j.operations.map((o) => ({ ...o, adaptive: undefined }))).toEqual(
            rings.operations.map((o) => ({ ...o, adaptive: undefined })),
        );
        // its roughing is cut adaptively: a helix down to each level, not a plunge
        const r1 = { ...j.operations[0], id: "a" };
        const tool = tools.find((t) => t.id === r1.toolId)!;
        const moves = operationMoves(r1, tool, { safeZ: 5, clearance: 1 });
        const ringMoves = operationMoves({ ...r1, adaptive: undefined }, tool, { safeZ: 5, clearance: 1 });
        expect(moves).not.toEqual(ringMoves);
        expect(Math.min(...moves.map((m) => m.z))).toBeCloseTo(-3.8, 6);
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

describe("broken edges", () => {
    // a block 20×20×10, its top edge chamfered 1 mm × 45° all round
    const position: number[] = [];
    const index: number[] = [];
    const faces: { start: number; count: number }[] = [];
    const quad = (q: number[][], up: boolean) => {
        const b = position.length / 3;
        for (const v of q) position.push(...v);
        const start = index.length;
        if (up) index.push(b, b + 1, b + 2, b, b + 2, b + 3);
        else index.push(b, b + 2, b + 1, b, b + 3, b + 2);
        faces.push({ start, count: 6 });
    };
    quad(
        [
            [1, 1, 10],
            [19, 1, 10],
            [19, 19, 10],
            [1, 19, 10],
        ],
        true,
    );
    quad(
        [
            [0, 0, 9],
            [20, 0, 9],
            [19, 1, 10],
            [1, 1, 10],
        ],
        true,
    );
    quad(
        [
            [20, 0, 9],
            [20, 20, 9],
            [19, 19, 10],
            [19, 1, 10],
        ],
        true,
    );
    quad(
        [
            [20, 20, 9],
            [0, 20, 9],
            [1, 19, 10],
            [19, 19, 10],
        ],
        true,
    );
    quad(
        [
            [0, 20, 9],
            [0, 0, 9],
            [1, 1, 10],
            [1, 19, 10],
        ],
        true,
    );
    quad(
        [
            [0, 0, 0],
            [20, 0, 0],
            [20, 20, 0],
            [0, 20, 0],
        ],
        false,
    );
    const r = readSolid({ position, index, faces })!;

    test("a chamfer is an edge, not 3D: its sharp edge, width and slope", () => {
        expect(r.other).toBe(0);
        expect(r.edges).toHaveLength(1);
        const e = r.edges[0];
        expect(e.z).toBeCloseTo(10, 6);
        expect(e.width).toBeCloseTo(1, 2);
        expect(e.angle).toBe(45);
        // the sharp edge: the block's outline 0…20, a closed line
        const pts = e.lines.flat();
        expect(Math.min(...pts.map((q) => q.x))).toBeCloseTo(0, 1);
        expect(Math.max(...pts.map((q) => q.x))).toBeCloseTo(20, 1);
    });

    test("done with the 90° chamfer cutter, sunk 1 mm on the edge, after the finishing", () => {
        const j = jobFromSolid(r, defaultTools(), 8, { face: 0 });
        const edge = j.operations.find((o) => o.name.startsWith("Кромка"))!;
        expect(edge.kind).toBe("engrave");
        expect(defaultTools().find((t) => t.id === edge.toolId)!.angle).toBe(90);
        expect(edge.depth).toBeCloseTo(1, 2);
        expect(j.operations.at(-1)!.name).toBe("Вырезать по контуру");
        expect(j.notes).not.toContain("sloped");
    });
});
