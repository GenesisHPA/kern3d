import { describe, expect, test } from "@rstest/core";
import { defaultMillMachine, millProgram } from "../../src/cam/camGcode";
import { type CamTool, defaultTools } from "../../src/cam/camTools";
import { guardRapids, StockMap } from "../../src/cam/stockMap";
import { heightField } from "../../src/cam/surface3d";
import { type CamOperation, type MillMove, operationMoves } from "../../src/cam/toolpath";

const square = (s: number, x = 0, y = 0) => [
    { x, y },
    { x: x + s, y },
    { x: x + s, y: y + s },
    { x, y: y + s },
];
const tool: CamTool = { ...defaultTools()[0], kind: "flat", diameter: 4, stepDown: 2, stepOver: 1.5 };
const vbit: CamTool = { ...defaultTools()[0], id: "v", kind: "vbit", diameter: 6, angle: 90 };
const box = { minX: 0, minY: 0, width: 60, height: 40, top: 0, bottom: -20 };

function op(more: Partial<CamOperation>): CamOperation {
    return {
        id: "o",
        name: "test",
        kind: "pocket",
        toolId: tool.id,
        depth: 5,
        side: "outside",
        climb: true,
        ramp: false,
        allowance: 0,
        tabs: { count: 0, width: 3, height: 1 },
        peck: 0,
        rings: [square(20, 10, 10)],
        points: [],
        ...more,
    };
}

/** The deepest any rapid of the program goes into the stock its moves before it left. */
function worstRapid(p: ReturnType<typeof millProgram>): number {
    const map = new StockMap(box, 0.2);
    let pos = { x: 0, y: 0, z: 5 };
    let worst = 0;
    for (const e of p.moves)
        for (const m of e.moves) {
            if (m.type === "rapid") {
                const r = e.tool.diameter / 2;
                worst = Math.max(worst, map.intrusion(pos, m, e.tool, r - 0.3));
            } else map.cut(pos, m, e.tool);
            pos = m;
        }
    return worst;
}

/** The most material any cutting move of the program takes at once in depth (over its tool's bottom). */
function deepestCut(p: ReturnType<typeof millProgram>): number {
    const map = new StockMap(box, 0.2);
    let pos = { x: 0, y: 0, z: 5 };
    let worst = 0;
    for (const e of p.moves)
        for (const m of e.moves) {
            if (m.type !== "rapid") {
                worst = Math.max(worst, map.intrusion(pos, m, e.tool, e.tool.diameter / 2 - 0.3));
                map.cut(pos, m, e.tool);
            }
            pos = m;
        }
    return worst;
}

describe("the stock left, and no rapid through it", () => {
    test("a cut lowers the stock under the cutter only", () => {
        const map = new StockMap(box, 0.25);
        map.cut({ x: 10, y: 20, z: -3 }, { x: 40, y: 20, z: -3 }, tool);
        expect(map.heightAt(25, 20)).toBeCloseTo(-3, 6);
        expect(map.heightAt(25, 21.9)).toBeCloseTo(-3, 6);
        expect(map.heightAt(25, 22.3)).toBe(0);
        // off the stock: nothing
        expect(map.heightAt(-5, 20)).toBe(-Infinity);
        // a rapid along the slot just over its floor is clear, one beside it is not
        expect(map.intrusion({ x: 12, y: 20, z: -2 }, { x: 38, y: 20, z: -2 }, tool, 1.7)).toBeLessThan(0);
        expect(map.intrusion({ x: 12, y: 24, z: -2 }, { x: 38, y: 24, z: -2 }, tool, 1.7)).toBeCloseTo(2, 6);
    });

    test("a V-bit's cone cuts a V; lifting it straight out is no crash", () => {
        const map = new StockMap(box, 0.1);
        map.cut({ x: 10, y: 20, z: -2 }, { x: 40, y: 20, z: -2 }, vbit);
        expect(map.heightAt(25, 20)).toBeCloseTo(-2, 1);
        expect(map.heightAt(25, 21)).toBeCloseTo(-1, 1);
        const moves: MillMove[] = [{ type: "rapid", x: 40, y: 20, z: 5 }];
        const g = guardRapids(moves, { x: 40, y: 20, z: -2 }, vbit, map, 1);
        expect(g.fixed).toBe(0);
        expect(g.moves).toEqual(moves);
    });

    test("a rapid across uncut stock is lifted over it, then down at rapid to just over the floor", () => {
        const map = new StockMap(box, 0.25);
        // two pockets 2 mm deep with the stock's top between them
        map.cut({ x: 5, y: 20, z: -2 }, { x: 15, y: 20, z: -2 }, tool);
        map.cut({ x: 45, y: 20, z: -2 }, { x: 55, y: 20, z: -2 }, tool);
        const g = guardRapids(
            [
                { type: "rapid", x: 50, y: 20, z: -1 },
                { type: "plunge", x: 50, y: 20, z: -3 },
            ],
            { x: 10, y: 20, z: -2 },
            tool,
            map,
            1,
        );
        expect(g.fixed).toBe(1);
        expect(g.moves).toEqual([
            { type: "rapid", x: 10, y: 20, z: 1 },
            { type: "rapid", x: 50, y: 20, z: 1 },
            { type: "rapid", x: 50, y: 20, z: -1 },
            { type: "plunge", x: 50, y: 20, z: -3 },
        ]);
    });

    test("a level said to start under cleared ground that nothing cleared: from the top in its steps", () => {
        const ops = [op({ startDepth: 3, depth: 5 })];
        const unsafe = millProgram(ops, [tool], defaultMillMachine());
        // without the stock it trusts the level: at rapid to a millimetre over −3, then 5 mm deep
        expect(unsafe.moves[0].moves.some((m) => m.type === "rapid" && m.z < -1)).toBe(true);
        expect(worstRapid(unsafe)).toBeGreaterThan(1);
        const p = millProgram(ops, [tool], defaultMillMachine(), undefined, box);
        expect(worstRapid(p)).toBeLessThanOrEqual(0.02);
        // the first way below the top at the plunge feed, not at rapid
        expect(p.moves[0].moves.find((m) => m.z < 0)?.type).toBe("plunge");
        // never deeper into the material than the tool's step
        expect(deepestCut(p)).toBeLessThanOrEqual(tool.stepDown + 0.05);
        expect(Math.min(...p.moves[0].moves.map((m) => m.z))).toBeCloseTo(-5, 6);
    });

    test("a finishing pass where its roughing could not get in: cut down in steps, never rapid into it", () => {
        // a wide pocket and a neck 4.2 mm wide: the 4 mm cutter with 0.2 mm on each wall cannot
        // rough it, the finishing pass on the wall can go through
        const shape = [
            { x: 5, y: 5 },
            { x: 25, y: 5 },
            { x: 25, y: 18 },
            { x: 45, y: 18 },
            { x: 45, y: 22.2 },
            { x: 25, y: 22.2 },
            { x: 25, y: 35 },
            { x: 5, y: 35 },
        ];
        const rough = op({ id: "r", rings: [shape], depth: 4.8, allowance: 0.2 });
        const finish = op({
            id: "f",
            rings: [shape],
            depth: 5,
            allowance: 0.2,
            finishPasses: 1,
            floorAllowance: 0.2,
            finishOnly: true,
        });
        const before = millProgram([rough, finish], [tool], defaultMillMachine());
        // the roughing never went into the neck
        expect(before.moves[0].moves.some((m) => m.x > 30)).toBe(false);
        expect(before.moves[1].moves.some((m) => m.x > 30)).toBe(true);
        // planned blind, its pass there takes the neck's full depth at once
        expect(deepestCut(before)).toBeGreaterThan(4);
        const p = millProgram([rough, finish], [tool], defaultMillMachine(), undefined, box);
        expect(worstRapid(p)).toBeLessThanOrEqual(0.02);
        expect(deepestCut(p)).toBeLessThanOrEqual(tool.stepDown + 0.05);
    });

    test("under ground really cleared before it the level still comes down at rapid", () => {
        const ops = [
            op({ id: "a", depth: 3, rings: [square(30, 5, 5)] }),
            op({ id: "b", startDepth: 3, depth: 5, rings: [square(16, 12, 12)] }),
        ];
        const p = millProgram(ops, [tool], defaultMillMachine(), undefined, box);
        expect(p.madeSafe).toBe(0);
        expect(worstRapid(p)).toBeLessThanOrEqual(0.02);
        const second = p.moves[1].moves;
        const deep = second.findIndex((m) => m.z < -1);
        expect(second[deep].type).toBe("rapid");
        expect(second[deep].z).toBeCloseTo(-2, 6);
    });

    test("the step-down finishing where its roughing never went: down in bands, not a band's depth at once", () => {
        // a pyramid 10 mm tall in a 40×40 stock; the roughing it counts on was never run
        const position = [0, 0, -10, 40, 0, -10, 40, 40, -10, 0, 40, -10, 20, 20, 0];
        const index = [0, 1, 4, 1, 2, 4, 2, 3, 4, 3, 0, 4];
        const stock = { minX: 0, minY: 0, width: 40, height: 40, top: 0, bottom: -10 };
        const surface = heightField({ position, index }, stock);
        const fine: CamTool = { ...tool, diameter: 3, stepDown: 0.9, stepOver: 1.2 };
        const terrace = op({
            kind: "rough3d",
            toolId: fine.id,
            depth: 10,
            cusp: 0.3,
            band: 2.3,
            roughBefore: { diameter: 6, allowance: 0.3, stepDown: 1.8 },
            rings: [square(30, 5, 5)],
        });
        const deepest = (moves: MillMove[]) => {
            const replay = new StockMap(stock, 0.25);
            let pos = { x: 0, y: 0, z: 5 };
            let worst = 0;
            for (const m of moves) {
                if (m.type !== "rapid") {
                    worst = Math.max(worst, replay.intrusion(pos, m, fine, 1.2));
                    replay.cut(pos, m, fine);
                }
                pos = m;
            }
            return worst;
        };
        const h = { safeZ: 5, clearance: 1 };
        // planned blind (the stock the roughing should have left), it takes over 5 mm at once
        expect(deepest(operationMoves(terrace, fine, h, surface))).toBeGreaterThan(4);
        const worst = deepest(operationMoves(terrace, fine, h, surface, new StockMap(stock, 0.25)));
        expect(worst).toBeLessThanOrEqual(2.3 + 0.1);
    });
});
