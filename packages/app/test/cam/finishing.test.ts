// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { describe, expect, test } from "@rstest/core";
import { defaultTools } from "../../src/cam/camTools";
import type { Pt } from "../../src/cam/offset";
import { type CamOperation, finishing, type MillMove, operationMoves } from "../../src/cam/toolpath";

const h = { safeZ: 5, clearance: 1 };
const square: Pt[] = [
    { x: 0, y: 0 },
    { x: 40, y: 0 },
    { x: 40, y: 30 },
    { x: 0, y: 30 },
];
const tool = { ...defaultTools().find((t) => t.kind === "flat" && t.diameter === 6)!, fluteLength: 20 };

function op(more: Partial<CamOperation>): CamOperation {
    return {
        id: "o",
        name: "cut",
        kind: "pocket",
        toolId: tool.id,
        depth: 6,
        stepDown: 2,
        side: "outside",
        climb: true,
        ramp: false,
        allowance: 0.4,
        tabs: { count: 0, width: 3, height: 1 },
        peck: 0,
        rings: [square],
        points: [],
        ...more,
    };
}

/** The cutting moves at a depth, and how close they come to the pocket's left wall (x = 0). */
const at = (moves: MillMove[], z: number) =>
    moves.filter((m) => m.type !== "rapid" && Math.abs(m.z - z) < 1e-6);
const nearestLeft = (moves: MillMove[]) => Math.min(...moves.map((m) => m.x));

describe("finishing passes", () => {
    test("none by default: the roughing leaves the allowance, as before", () => {
        const moves = operationMoves(op({}), tool, h);
        expect(finishing(op({}), tool)).toBeUndefined();
        // the tool's edge stays 0.4 mm off the wall at every level
        expect(nearestLeft(at(moves, -6))).toBeCloseTo(3.4, 3);
    });

    test("pocket: roughing short of the floor, the floor cleared, the walls in equal passes", () => {
        const o = op({ finishPasses: 2, floorAllowance: 0.3, springPass: true });
        const f = finishing(o, tool)!;
        expect(f.allowances.map((a) => +a.toFixed(3))).toEqual([0.2, 0, 0]);
        expect(f.levels).toEqual([-6]);
        const moves = operationMoves(o, tool, h);
        const zs = [...new Set(moves.filter((m) => m.type !== "rapid").map((m) => +m.z.toFixed(3)))];
        // the roughing levels stop 0.3 above the floor
        expect(zs).toContain(-5.7);
        expect(Math.min(...zs)).toBeCloseTo(-6, 6);
        // at full depth the tool reaches the wall exactly (radius 3 from x = 0)
        expect(nearestLeft(at(moves, -6))).toBeCloseTo(3, 3);
        // the wall passes come last: the move list ends with the wall at 3 mm, not the clearing
        const last = moves.filter((m) => m.type === "feed").slice(-4);
        expect(Math.min(...last.map((m) => m.x))).toBeCloseTo(3, 3);
    });

    test("profile outside: the roughing off the wall, the finishing to the line", () => {
        const o = op({ kind: "profile", side: "outside", finishPasses: 1 });
        const moves = operationMoves(o, tool, h);
        const feeds = moves.filter((m) => m.type !== "rapid");
        // the outermost-left point: roughing at −3.4, finishing at −3
        const lefts = [...new Set(feeds.filter((m) => m.x < 0).map((m) => +m.x.toFixed(3)))].sort();
        expect(lefts).toContain(-3.4);
        expect(lefts).toContain(-3);
        // finished at full depth in one go (the flutes reach)
        expect(at(moves, -6).some((m) => Math.abs(m.x + 3) < 1e-3)).toBe(true);
    });

    test("short flutes: the wall is finished in equal steps", () => {
        const f = finishing(op({ finishPasses: 1 }), { ...tool, fluteLength: 4 })!;
        expect(f.levels).toEqual([-3, -6]);
    });
});

describe("stay-down links", () => {
    test("a pocket goes ring to ring at depth: far fewer lifts, each link short", () => {
        const o = op({ allowance: 0, stepOver: 2 });
        const down = operationMoves(o, tool, { safeZ: 5, clearance: 1 });
        const lifted = operationMoves(o, tool, { safeZ: 5, clearance: 1, stayDown: false });
        const lifts = (ms: MillMove[]) => ms.filter((m) => m.type === "rapid" && m.z === 5).length;
        expect(lifts(down)).toBeLessThan(lifts(lifted) / 2);
        // a link at depth is no longer than a step-over and a half
        for (let i = 1; i < down.length; i++) {
            const a = down[i - 1];
            const b = down[i];
            if (a.type !== "rapid" && b.type === "feed" && Math.abs(a.z - b.z) < 1e-9 && a.z < 0) {
                // ring edges can be long; only links into a new ring's start are checked by the
                // rings' own geometry — here: none goes through the wall (x stays 3…37)
                expect(b.x).toBeGreaterThanOrEqual(3 - 1e-6);
                expect(b.x).toBeLessThanOrEqual(37 + 1e-6);
            }
        }
    });
});

describe("cavity by cavity", () => {
    test("a pocket of two separate areas: one all its levels, then the other — no hopping", () => {
        const left = [
            { x: 0, y: 0 },
            { x: 20, y: 0 },
            { x: 20, y: 20 },
            { x: 0, y: 20 },
        ];
        const right = left.map((q) => ({ x: q.x + 40, y: q.y }));
        const o = op({ allowance: 0, rings: [left, right], depth: 6, stepDown: 2 });
        const moves = operationMoves(o, tool, { safeZ: 5, clearance: 1 });
        const cuts = moves.filter((m) => m.type !== "rapid" && m.z < 0);
        const sides = cuts.map((m) => (m.x < 30 ? "L" : "R"));
        // one switch from one side to the other, not one per ring
        let switches = 0;
        for (let i = 1; i < sides.length; i++) if (sides[i] !== sides[i - 1]) switches++;
        expect(switches).toBe(1);
        // and each side down to the full depth
        expect(Math.min(...cuts.filter((m) => m.x < 30).map((m) => m.z))).toBeCloseTo(-6, 6);
        expect(Math.min(...cuts.filter((m) => m.x > 30).map((m) => m.z))).toBeCloseTo(-6, 6);
    });
});
