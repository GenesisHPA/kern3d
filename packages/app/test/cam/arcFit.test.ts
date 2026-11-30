// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { describe, expect, test } from "@rstest/core";
import { fitArcs } from "../../src/cam/arcFit";

const ring = (cx: number, cy: number, r: number, n: number, from: number, to: number, z0 = 0, z1 = 0) =>
    Array.from({ length: n + 1 }, (_, i) => {
        const a = from + ((to - from) * i) / n;
        return { x: cx + r * Math.cos(a), y: cy + r * Math.sin(a), z: z0 + ((z1 - z0) * i) / n };
    });

describe("arc fitting", () => {
    test("points on a circle become one arc, the right way round", () => {
        const pts = ring(10, 5, 4, 60, 0, Math.PI * 1.5);
        const pieces = fitArcs(pts[0], pts.slice(1));
        expect(pieces).toHaveLength(1);
        const a = pieces[0];
        expect(a.kind).toBe("arc");
        if (a.kind === "arc") {
            expect(a.cx).toBeCloseTo(10, 3);
            expect(a.cy).toBeCloseTo(5, 3);
            expect(a.clockwise).toBe(false);
        }
    });

    test("a helix (Z even with the angle) is an arc too; a full turn is split", () => {
        const pts = ring(0, 0, 3, 120, 0, -Math.PI * 4, 0, -2);
        const pieces = fitArcs(pts[0], pts.slice(1));
        // arcs (each under a full turn) cover nearly all of it; a short tail may stay lines
        const covered = pieces.reduce((n, q) => n + (q.kind === "arc" ? q.points : 0), 0);
        expect(covered).toBeGreaterThanOrEqual(110);
        expect(pieces.length).toBeLessThanOrEqual(8);
        expect(pieces.at(-1)!.to.z).toBeCloseTo(-2, 6);
        expect((pieces[0] as { clockwise: boolean }).clockwise).toBe(true);
    });

    test("a zig-zag and a straight run stay lines", () => {
        const zig = Array.from({ length: 12 }, (_, i) => ({ x: i, y: i % 2, z: 0 }));
        expect(fitArcs(zig[0], zig.slice(1)).every((q) => q.kind === "line")).toBe(true);
        const line = Array.from({ length: 12 }, (_, i) => ({ x: i, y: 2 * i, z: 0 }));
        expect(fitArcs(line[0], line.slice(1)).every((q) => q.kind === "line")).toBe(true);
    });

    test("a square's rounded corners: arcs at the corners, lines on the sides", () => {
        const pts = [
            ...ring(0, 0, 2, 12, Math.PI, Math.PI * 1.5).map((q) => ({ ...q })),
            { x: 10, y: -2, z: 0 },
            ...ring(10, 0, 2, 12, -Math.PI / 2, 0),
        ];
        const pieces = fitArcs(pts[0], pts.slice(1));
        expect(pieces.filter((q) => q.kind === "arc")).toHaveLength(2);
        expect(pieces.length).toBeLessThanOrEqual(4);
    });
});
