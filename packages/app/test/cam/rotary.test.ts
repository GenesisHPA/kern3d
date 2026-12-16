import { describe, expect, test } from "@rstest/core";
import { defaultMillJob, parseMillJob } from "../../src/cam/camData";
import { defaultMillMachine, millProgram } from "../../src/cam/camGcode";
import { type CamTool, defaultTools } from "../../src/cam/camTools";
import {
    axisPlacement,
    helixMoves4,
    indexAngles,
    nearestTurn,
    parseAngles,
    type RotarySettings,
    sideSurface,
    threadDepths,
    toPartFrame,
    turn,
    wrapMoves,
} from "../../src/cam/rotary";
import type { CamOperation, MillMove } from "../../src/cam/toolpath";

const tool: CamTool = {
    ...defaultTools()[0],
    diameter: 2,
    stepDown: 0.5,
    stepOver: 0.8,
    feed: 600,
    plunge: 200,
};
const h = { safeZ: 5, clearance: 1 };
const rotX: RotarySettings = { enabled: true, axis: "x", diameter: 20, feedMode: "g93" };

function op(more: Partial<CamOperation>): CamOperation {
    return {
        id: "o",
        name: "test",
        kind: "helix4",
        toolId: tool.id,
        depth: 1,
        side: "on",
        climb: true,
        ramp: false,
        allowance: 0,
        tabs: { count: 0, width: 3, height: 1 },
        peck: 0,
        rings: [],
        points: [],
        ...more,
    };
}

const machine = (rotary?: RotarySettings) => ({ ...defaultMillMachine(), rotary, spindleDelay: 0 });
const cuts = (m: MillMove[]) => m.filter((x) => x.type === "feed" && x.z < 10 - 1e-9);
const aWords = (gcode: string) =>
    gcode
        .split("\n")
        .map((l) => /A(-?[\d.]+)/.exec(l))
        .filter((x) => x !== null)
        .map((x) => Number(x![1]));

/** How a helix in the part frame turns about +X as it goes along +X: +1 right hand, −1 left. */
function handedness(moves: MillMove[]): number {
    const pts = toPartFrame(moves, "x", 2);
    let s = 0;
    for (let i = 1; i < pts.length; i++) {
        const p = pts[i - 1];
        const q = pts[i];
        if (Math.abs(q.x - p.x) < 1e-9) continue;
        // the angular step about +X (from +Y towards +Z) times the step along X
        const w = p.y * q.z - p.z * q.y;
        s += Math.sign(w * (q.x - p.x));
    }
    return Math.sign(s);
}

describe("4th axis: angles", () => {
    test("the short way round, half a turn forward", () => {
        expect(nearestTurn(10, 350)).toBeCloseTo(370, 9);
        expect(nearestTurn(0, 3600)).toBeCloseTo(3600, 9);
        expect(nearestTurn(270, 0)).toBeCloseTo(-90, 9);
        expect(nearestTurn(180, 0)).toBeCloseTo(180, 9);
        expect(nearestTurn(-180, 0)).toBeCloseTo(180, 9);
    });

    test("angles from text; an operation with none is at A 0", () => {
        expect(parseAngles("0, 90; 180 270")).toEqual([0, 90, 180, 270]);
        expect(parseAngles("45,5")).toEqual([45, 5]);
        expect(indexAngles(op({}))).toEqual([0]);
        expect(indexAngles(op({ indexAngles: [0, 120, 240] }))).toEqual([0, 120, 240]);
    });

    test("a turn about X is by the right hand: +90° carries +Y to +Z", () => {
        const p = turn({ x: 1, y: 1, z: 0 }, "x", 90);
        expect(p.x).toBeCloseTo(1, 9);
        expect(p.y).toBeCloseTo(0, 9);
        expect(p.z).toBeCloseTo(1, 9);
        // about Y: +90° carries +Z to +X
        const q = turn({ x: 0, y: 2, z: 1 }, "y", 90);
        expect(q.x).toBeCloseTo(1, 9);
        expect(q.z).toBeCloseTo(0, 9);
        expect(q.y).toBeCloseTo(2, 9);
    });
});

describe("4th axis: helical groove / thread", () => {
    const base = op({ rotaryStart: 0, rotaryEnd: 10, pitch: 2, depth: 1, passes: 4 });

    test("the lead: A turns 360° per pitch along the axis, down for a right hand", () => {
        const m = cuts(helixMoves4(base, tool, h, rotX));
        expect(m).toHaveLength(4);
        for (const c of m) {
            expect(c.x).toBeCloseTo(10, 9);
            expect(c.y).toBeCloseTo(0, 9);
            expect(c.a).toBeCloseTo(-1800, 9);
        }
        const left = cuts(helixMoves4({ ...base, leftHand: true }, tool, h, rotX));
        for (const c of left) expect(c.a).toBeCloseTo(1800, 9);
    });

    test("the hand is true on the part", () => {
        expect(handedness(helixMoves4(base, tool, h, rotX))).toBe(1);
        expect(handedness(helixMoves4({ ...base, leftHand: true }, tool, h, rotX))).toBe(-1);
        // run backwards along the axis it is still the same thread
        expect(handedness(helixMoves4({ ...base, rotaryStart: 10, rotaryEnd: 0 }, tool, h, rotX))).toBe(1);
    });

    test("passes go deeper by equal chip area, to the full depth", () => {
        expect(threadDepths(1, 4)).toEqual([0.5, Math.sqrt(0.5), Math.sqrt(0.75), 1]);
        const z = cuts(helixMoves4(base, tool, h, rotX)).map((c) => c.z);
        expect(z.map((v) => 10 - v)).toEqual(threadDepths(1, 4).map((d) => expect.closeTo(d, 9)));
        // no count — as many as the step down needs; a spring pass repeats the last
        const n = cuts(helixMoves4({ ...base, passes: undefined, springPass: true }, tool, h, rotX));
        expect(n).toHaveLength(3);
        expect(10 - n[2].z).toBeCloseTo(1, 9);
    });

    test("starts are evenly round, all at one depth before the next", () => {
        const m = helixMoves4({ ...base, starts: 3, passes: 2 }, tool, h, rotX);
        const plunges = m.filter((x) => x.type === "plunge");
        expect(plunges.map((p) => p.a)).toEqual([0, 120, 240, 0, 120, 240]);
        expect(plunges[0].z).toBeCloseTo(plunges[2].z, 9);
        expect(plunges[3].z).toBeLessThan(plunges[0].z);
    });

    test("in and out radially, the turn only at the safe radius", () => {
        const m = helixMoves4(base, tool, h, rotX);
        for (let i = 1; i < m.length; i++)
            if (m[i].a !== m[i - 1].a && m[i].type === "rapid") expect(m[i - 1].z).toBeCloseTo(15, 9);
        expect(m[0]).toMatchObject({ type: "rapid", x: 0, z: 15, a: 0 });
        const plunge = m.find((x) => x.type === "plunge")!;
        expect(plunge.x).toBe(0);
    });

    test("an axis along Y moves Y with A, X stays on the axis", () => {
        const m = cuts(helixMoves4(base, tool, h, { ...rotX, axis: "y" }));
        for (const c of m) {
            expect(c.x).toBe(0);
            expect(c.y).toBeCloseTo(10, 9);
        }
    });
});

describe("4th axis: wrapping", () => {
    test("round the circumference is A by the surface diameter, depth from it", () => {
        const D = 20;
        const quarter = (Math.PI * D) / 4;
        const line = [
            { x: 0, y: 0 },
            { x: 5, y: quarter },
        ];
        const m = wrapMoves(op({ kind: "wrap4", rings: [line], depth: 1 }), tool, h, rotX);
        const c = m.filter((x) => x.type === "feed");
        expect(c.length).toBeGreaterThan(0);
        expect(Math.max(...c.map((x) => Math.abs(x.a ?? 0)))).toBeCloseTo(90, 6);
        expect(Math.min(...m.map((x) => x.z))).toBeCloseTo(9, 9);
        // a smaller surface: the same mm round it are more degrees
        const small = wrapMoves(
            op({ kind: "wrap4", rings: [line], depth: 0.5, wrapDiameter: 10 }),
            tool,
            h,
            rotX,
        );
        expect(Math.max(...small.map((x) => Math.abs(x.a ?? 0)))).toBeCloseTo(180, 6);
    });
});

describe("4th axis: the program", () => {
    test("A 0 at the start, Z0 on the axis, the safe radius over the stock", () => {
        const p = millProgram([], [tool], machine(rotX));
        const lines = p.gcode.split("\n");
        expect(lines).toContain("G0 Z15");
        expect(lines).toContain("G0 A0");
        const plain = millProgram([], [tool], machine());
        expect(plain.gcode).not.toMatch(/A0/);
    });

    test("a rotary operation without the axis on is skipped", () => {
        const p = millProgram([op({ rotaryStart: 0, rotaryEnd: 10, pitch: 2 })], [tool], machine());
        expect(p.skipped.map((s) => s.reason)).toEqual(["noRotary"]);
    });

    test("G93: every turning cut has F = feed / its true length", () => {
        const o = op({ rotaryStart: 0, rotaryEnd: 10, pitch: 2, depth: 1, passes: 1 });
        const p = millProgram([o], [tool], machine(rotX));
        const line = p.gcode.split("\n").find((l) => /A-1800/.test(l))!;
        expect(line).toMatch(/X10/);
        const r = 9; // the tip's radius on the pass
        const length = Math.hypot(10, (r * 1800 * Math.PI) / 180);
        const F = Number(/F([\d.]+)/.exec(line)![1]);
        expect(F).toBeCloseTo(600 / length, 4);
        const i = p.gcode.indexOf(line);
        expect(p.gcode.lastIndexOf("G93", i)).toBeGreaterThan(-1);
        // back to G94 before a plain feed and at the end
        expect(p.gcode.indexOf("G94", i)).toBeGreaterThan(i);
    });

    test("G94: F scaled so a degree read as a millimetre gives the true speed", () => {
        const o = op({ rotaryStart: 0, rotaryEnd: 10, pitch: 2, depth: 1, passes: 1 });
        const p = millProgram([o], [tool], machine({ ...rotX, feedMode: "g94" }));
        const line = p.gcode.split("\n").find((l) => /A-1800/.test(l))!;
        const length = Math.hypot(10, (9 * 1800 * Math.PI) / 180);
        const F = Number(/F([\d.]+)/.exec(line)![1]);
        expect(F).toBeCloseTo((600 * Math.hypot(10, 1800)) / length, 0);
        expect(p.gcode).not.toMatch(/G93/);
    });

    test("multi-pass threads never unwind: each pass starts the short way from where A is", () => {
        const o = op({ rotaryStart: 0, rotaryEnd: 10, pitch: 2, depth: 1, passes: 3, leftHand: true });
        const a = aWords(millProgram([o], [tool], machine(rotX)).gcode);
        // 0, then +1800 per pass, never back
        for (let i = 1; i < a.length; i++) expect(a[i]).toBeGreaterThanOrEqual(a[i - 1] - 1e-9);
        expect(a.at(-1)).toBeCloseTo(5400, 6);
        // the time: the true length at the feed
        const p = millProgram([o], [tool], machine(rotX));
        expect(p.seconds).toBeGreaterThan(((3 * Math.hypot(10, (9 * 1800 * Math.PI) / 180)) / 600) * 60);
    });

    test("reversed: A written with the other sign", () => {
        const o = op({ rotaryStart: 0, rotaryEnd: 10, pitch: 2, depth: 1, passes: 1 });
        const a = aWords(millProgram([o], [tool], machine({ ...rotX, reverse: true })).gcode);
        expect(a).toContain(1800);
    });

    test("indexed 3+1: each side cut at its A, raised to the stock's radius, turned only up high", () => {
        const square = [
            { x: 2, y: -3 },
            { x: 8, y: -3 },
            { x: 8, y: 3 },
            { x: 2, y: 3 },
        ];
        const o = op({ kind: "pocket", rings: [square], depth: 1, indexAngles: [0, 90, 180, 270] });
        const p = millProgram([o], [tool], machine(rotX));
        const lines = p.gcode.split("\n");
        expect(lines.filter((l) => /^G0 A/.test(l))).toEqual(["G0 A0", "G0 A90", "G0 A180", "G0 A270"]);
        const moves = p.moves[0].moves;
        expect(new Set(moves.map((m) => m.a))).toEqual(new Set([0, 90, 180, 270]));
        // the pocket's floor: 1 mm under the stock's top (radius 10)
        expect(Math.min(...moves.map((m) => m.z))).toBeCloseTo(9, 6);
        // before every turn the cutter is at the safe radius
        lines.forEach((l, i) => {
            if (!/^G0 A/.test(l) || i === 0) return;
            const before = lines.slice(0, i).reverse();
            const z = before.map((x) => /Z(-?[\d.]+)/.exec(x)).find((x) => x !== null);
            expect(Number(z![1])).toBeGreaterThanOrEqual(15 - 1e-9);
        });
        // no turning while cutting: G1 lines have no A
        expect(lines.filter((l) => /^G[123]/.test(l) && /A/.test(l))).toEqual([]);
    });

    test("indexed 3D: the part seen from the side turned up", () => {
        // a flat plate 2 mm thick lying at z 0…2 on the axis: from above at A 0 its top is at
        // z 2 (8 under the stock's top); turned 90° its edge stands up to 5 (y ±5)
        const position = new Float32Array([0, -5, 2, 10, -5, 2, 10, 5, 2, 0, 5, 2]);
        const mesh = { position, index: new Uint32Array([0, 1, 2, 0, 2, 3]) };
        const stock = { minX: 0, minY: 0, width: 10, height: 10 };
        const at0 = sideSurface(mesh, stock, rotX, 0);
        const mid = (f: typeof at0) =>
            f.z[Math.round((0 - f.minY) / f.cell) * f.cols + Math.round((5 - f.minX) / f.cell)];
        expect(mid(at0)).toBeCloseTo(2 - 10, 4);
        // at 180° the plate is under the axis, seen from above at −2
        const at180 = sideSurface(mesh, stock, rotX, 180);
        expect(mid(at180)).toBeCloseTo(-2 - 10, 4);
    });

    test("the part centred on the axis", () => {
        const position = new Float32Array([10, 20, 0, 30, 40, 6]);
        const p = axisPlacement(position, "x", 2);
        expect(p.shift).toEqual([-8, -30, -3]);
        expect(p.length).toBe(20);
        expect(p.radius).toBeCloseTo(Math.hypot(10, 3), 9);
    });
});

describe("4th axis: the job and the preview", () => {
    test("the axis settings and the operations' fields survive a save", () => {
        const job = defaultMillJob();
        job.machine.rotary = { enabled: true, axis: "y", diameter: 32, reverse: true, feedMode: "g94" };
        job.operations.push(
            op({
                rotaryStart: 1,
                rotaryEnd: 9,
                pitch: 1.5,
                starts: 2,
                leftHand: true,
                passes: 5,
                wrapDiameter: 30,
            }),
            op({ id: "p", kind: "pocket", indexAngles: [0, 120, 240] }),
        );
        const back = parseMillJob(JSON.stringify(job));
        expect(back.machine.rotary).toEqual(job.machine.rotary);
        expect(back.operations[0]).toMatchObject({
            kind: "helix4",
            rotaryStart: 1,
            rotaryEnd: 9,
            pitch: 1.5,
            starts: 2,
            leftHand: true,
            passes: 5,
            wrapDiameter: 30,
        });
        expect(back.operations[1].indexAngles).toEqual([0, 120, 240]);
        // an old job has no axis
        expect(parseMillJob(JSON.stringify(defaultMillJob())).machine.rotary).toBeUndefined();
    });

    test("a helix shown on the part lies on its radius and goes round", () => {
        const m = helixMoves4(
            op({ rotaryStart: 0, rotaryEnd: 4, pitch: 2, depth: 1, passes: 1 }),
            tool,
            h,
            rotX,
        );
        const cut = m.findIndex((x) => x.type === "feed");
        const shown = toPartFrame(m.slice(0, cut + 1), "x", 5);
        const on = shown.slice(-144);
        expect(on).toHaveLength(144); // 720° in 5° steps
        for (const p of on) expect(Math.hypot(p.y, p.z)).toBeCloseTo(9, 6);
        expect(Math.min(...on.map((p) => p.y))).toBeCloseTo(-9, 3);
        expect(Math.max(...on.map((p) => p.y))).toBeCloseTo(9, 3);
    });
});
