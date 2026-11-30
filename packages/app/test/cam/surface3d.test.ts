// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { describe, expect, test } from "@rstest/core";
import { defaultTools } from "../../src/cam/camTools";
import { finish3d, heightField, rough3d, tipHeights } from "../../src/cam/surface3d";
import { operationMoves } from "../../src/cam/toolpath";

// a pyramid: base 40×40 at z −10, apex at (20, 20, 0) — the stock 40×40×10, top Z 0
const position = [0, 0, -10, 40, 0, -10, 40, 40, -10, 0, 40, -10, 20, 20, 0];
const index = [0, 1, 4, 1, 2, 4, 2, 3, 4, 3, 0, 4];
const stock = { minX: 0, minY: 0, width: 40, height: 40, top: 0, bottom: -10 };
const pyramid = (x: number, y: number) =>
    x < 0 || y < 0 || x > 40 || y > 40
        ? -10
        : -10 + 10 * (1 - Math.max(Math.abs(x - 20), Math.abs(y - 20)) / 20);

const tools = defaultTools();
const ball = tools.find((t) => t.kind === "ball")!;
const flat = tools.find((t) => t.kind === "flat" && t.diameter === 6)!;

describe("3D milling on a height field", () => {
    const f = heightField({ position, index }, stock);

    test("the height field is the part's top", () => {
        const at = (x: number, y: number) =>
            f.z[Math.round((y - f.minY) / f.cell) * f.cols + Math.round((x - f.minX) / f.cell)];
        expect(at(20, 20)).toBeCloseTo(0, 0);
        expect(at(10, 20)).toBeCloseTo(-5, 0);
        expect(at(-5, -5)).toBe(-10);
    });

    test("finishing with a ball: the ball never goes into the pyramid", () => {
        const tips = tipHeights(f, ball, 0);
        const moves = finish3d(f, tips, ball, { stepOver: 1, maxDepth: 10, alongY: false }, 5);
        expect(moves.length).toBeGreaterThan(100);
        const r = ball.diameter / 2;
        let worst = 0;
        for (const m of moves) {
            if (m.type === "rapid") continue;
            // the ball's centre is r above the tip: every point of the part within r of the axis
            // must be under the ball
            for (let dx = -r; dx <= r; dx += 0.5)
                for (let dy = -r; dy <= r; dy += 0.5) {
                    const d = Math.hypot(dx, dy);
                    if (d > r) continue;
                    const under = m.z + r - Math.sqrt(r * r - d * d);
                    worst = Math.max(worst, pyramid(m.x + dx, m.y + dy) - under);
                }
        }
        // within the grid's step (a cell, its slope)
        expect(worst).toBeLessThan(f.cell * 0.6);
        // and it does come down onto the surface: at the apex the tip is near the top
        const nearApex = moves.filter((m) => Math.hypot(m.x - 20, m.y - 20) < 0.6);
        expect(Math.max(...nearApex.map((m) => m.z))).toBeGreaterThan(-0.6);
    });

    test("roughing with a flat mill leaves the allowance and goes level by level", () => {
        const tips = tipHeights(f, flat, 0.3);
        const levels = rough3d(
            f,
            tips,
            flat,
            { stepDown: 2, stepOver: 2.5, maxDepth: 10, climb: true },
            stock,
        );
        expect(levels.map((l) => +l.z.toFixed(3))).toEqual([-2, -4, -6, -8, -10]);
        // the top level: a ring round the apex, which stays (the tool centre ≥ r + 0.3 off it)
        for (const l of levels)
            for (const ring of l.rounds.flat())
                for (const q of ring) {
                    // the flat bottom of the cutter: nowhere under it is the part above the level − 0.3
                    let high = -10;
                    for (let dx = -3; dx <= 3; dx += 0.5)
                        for (let dy = -3; dy <= 3; dy += 0.5)
                            if (Math.hypot(dx, dy) <= 3) high = Math.max(high, pyramid(q.x + dx, q.y + dy));
                    if (high > -10) expect(high).toBeLessThan(l.z - 0.3 + f.cell * 1.5);
                }
    });

    test("operations: the 3D ones need the surface, then give moves", () => {
        const op = {
            id: "a",
            name: "",
            kind: "finish3d" as const,
            toolId: ball.id,
            depth: 10,
            side: "outside" as const,
            climb: true,
            ramp: false,
            allowance: 0,
            tabs: { count: 0, width: 4, height: 1 },
            peck: 0,
            rings: [],
            points: [],
        };
        const h = { safeZ: 5, clearance: 1 };
        expect(operationMoves(op, ball, h)).toHaveLength(0);
        expect(operationMoves(op, ball, h, f).length).toBeGreaterThan(10);
        expect(
            operationMoves({ ...op, kind: "rough3d", toolId: flat.id }, flat, h, f).length,
        ).toBeGreaterThan(10);
    });
});
