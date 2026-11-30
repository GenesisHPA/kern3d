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
        expect([...new Set(levels.map((l) => +l.z.toFixed(3)))].sort((a, b) => b - a)).toEqual([
            -2, -4, -6, -8, -10,
        ]);
        // each pass starts where the one above it ended
        for (const l of levels) expect(l.from).toBeGreaterThan(l.z);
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

    test("two cavities with a wall between: finished one by one, never over the wall", () => {
        // a block 60×40, top Z 0, two pockets 15×20 down to Z −8 with upright walls
        const rects: [number, number, number, number, number][] = [
            [0, 0, 60, 10, 0],
            [0, 30, 60, 40, 0],
            [0, 10, 10, 30, 0],
            [25, 10, 35, 30, 0],
            [50, 10, 60, 30, 0],
            [10, 10, 25, 30, -8],
            [35, 10, 50, 30, -8],
        ];
        const position: number[] = [];
        const index: number[] = [];
        for (const [x0, y0, x1, y1, z] of rects) {
            const b = position.length / 3;
            position.push(x0, y0, z, x1, y0, z, x1, y1, z, x0, y1, z);
            index.push(b, b + 1, b + 2, b, b + 2, b + 3);
        }
        const block = { minX: 0, minY: 0, width: 60, height: 40, top: 0, bottom: -12 };
        const g = heightField({ position, index }, block);
        const height = (x: number, y: number) => {
            for (const [x0, y0, x1, y1, z] of rects.slice(5))
                if (x > x0 && x < x1 && y > y0 && y < y1) return z;
            return x >= 0 && y >= 0 && x <= 60 && y <= 40 ? 0 : -12;
        };
        const tips = tipHeights(g, ball, 0);
        const moves = finish3d(
            g,
            tips,
            ball,
            { stepOver: 0.5, stepDown: 0.5, maxDepth: 12, alongY: false },
            5,
        );
        // no feed move rides over higher ground than its two ends (it would climb the wall)
        let prev = moves[0];
        for (const m of moves.slice(1)) {
            if (m.type === "feed" && prev.type !== "rapid") {
                const n = Math.ceil(Math.hypot(m.x - prev.x, m.y - prev.y) / 0.2);
                for (let i = 1; i < n; i++) {
                    const t = i / n;
                    const x = prev.x + (m.x - prev.x) * t;
                    const y = prev.y + (m.y - prev.y) * t;
                    // the ball's lowest point may sit on a wall top at most where both ends do
                    expect(height(x, y) - Math.max(m.z, prev.z)).toBeLessThan(0.3);
                }
            }
            prev = m;
        }
        // the walls are followed at constant Z: in the pockets, feed moves going down a wall
        // (a big Z change over a short distance) are none
        prev = moves[0];
        for (const m of moves.slice(1)) {
            if (m.type === "feed" && prev.type === "feed") {
                const run = Math.hypot(m.x - prev.x, m.y - prev.y);
                expect(Math.abs(m.z - prev.z)).toBeLessThan(run * Math.tan((45 * Math.PI) / 180) + 0.3);
            }
            prev = m;
        }
        // the pocket floors are reached (outside, the block's own walls go down to its bottom)
        const inside = moves.filter((m) => m.x > 11 && m.x < 49 && m.y > 11 && m.y < 29);
        expect(Math.min(...inside.map((m) => m.z))).toBeCloseTo(-8, 1);
    });

    test("roughing two cavities: one is taken all the way down before the other", () => {
        const rects: [number, number, number, number, number][] = [
            [0, 0, 60, 10, 0],
            [0, 30, 60, 40, 0],
            [0, 10, 10, 30, 0],
            [25, 10, 35, 30, 0],
            [50, 10, 60, 30, 0],
            [10, 10, 25, 30, -8],
            [35, 10, 50, 30, -8],
        ];
        const position: number[] = [];
        const index: number[] = [];
        for (const [x0, y0, x1, y1, z] of rects) {
            const b = position.length / 3;
            position.push(x0, y0, z, x1, y0, z, x1, y1, z, x0, y1, z);
            index.push(b, b + 1, b + 2, b, b + 2, b + 3);
        }
        const block = { minX: 0, minY: 0, width: 60, height: 40, top: 0, bottom: -12 };
        const g = heightField({ position, index }, block);
        // a cutter that fits each pocket, but no deeper than the floors (8 mm)
        const passes = rough3d(
            g,
            tipHeights(g, { ...flat, diameter: 4 }, 0),
            { ...flat, diameter: 4 },
            { stepDown: 2, stepOver: 1.5, maxDepth: 8, climb: true },
            block,
        );
        // area by area: each one all the way down (−2, −4, −6, −8) before the next; the two
        // pockets and the strips round the block (the cutter running off its edge) each so
        const zs = passes.map((p) => p.z);
        for (let i = 0; i < zs.length; i += 4) expect(zs.slice(i, i + 4)).toEqual([-2, -4, -6, -8]);
        const inPockets = passes.filter((p) => p.rounds[0][0].every((q) => q.y > 9 && q.y < 31));
        expect(inPockets.length).toBe(8);
    });
});

describe("step-down finishing", () => {
    test("on the pyramid's 45° faces the steps keep the cusp: dz·cos 45° ≤ 0.05", () => {
        const g = heightField({ position, index }, stock);
        const tips = tipHeights(g, flat, 0);
        const passes = rough3d(
            g,
            tips,
            flat,
            { stepDown: 2, stepOver: 2, maxDepth: 10, climb: true, terrace: { cusp: 0.05, band: 2.5 } },
            stock,
        );
        const zs = [...new Set(passes.map((p) => +p.z.toFixed(4)))].sort((a, b) => b - a);
        for (let i = 1; i < zs.length; i++)
            expect(zs[i - 1] - zs[i]).toBeLessThanOrEqual(0.05 / Math.cos(Math.PI / 4) + 1e-6);
        // each band entered just above its own material, not from the top
        for (const p of passes) expect(p.from - p.z).toBeLessThanOrEqual(2.5 + 1e-6);
    });
});
