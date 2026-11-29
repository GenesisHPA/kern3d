// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { describe, expect, test } from "@rstest/core";
import { exportEzd, HATCH_CROSS, hatchArgs } from "../../src/laser/ezdExport";
import { importEzd } from "../../src/laser/ezdImport";
import { generateGcode } from "../../src/laser/gcode";
import type { LaserPath, Pt } from "../../src/laser/geometry";
import { fillAngles, fillPlan, hatchPaths, stitchPaths } from "../../src/laser/hatch";
import { hatchTogether } from "../../src/laser/hatchGroup";
import { burnPolylines, jczProgram } from "../../src/laser/jczProgram";
import {
    defaultOperation,
    type LaserJobData,
    type LaserOperation,
    type LaserVectorObject,
    parseLaserJob,
    stringifyLaserJob,
} from "../../src/laser/laserData";
import { List } from "../../src/laser/lmc";
import { defaultMachineProfile, type MachineProfile } from "../../src/laser/machineProfile";
import { applyMaterial, parseMaterials, presetOf } from "../../src/laser/materials";

function rect(x: number, y: number, w: number, h: number, closed = true): LaserPath {
    return {
        closed,
        points: [
            { x, y },
            { x: x + w, y },
            { x: x + w, y: y + h },
            { x, y: y + h },
        ],
    };
}

function vector(id: string, paths: LaserPath[], op: Partial<LaserOperation> = {}): LaserVectorObject {
    const xs = paths.flatMap((p) => p.points.map((q) => q.x));
    const ys = paths.flatMap((p) => p.points.map((q) => q.y));
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    const width = Math.max(...xs) - x;
    const height = Math.max(...ys) - y;
    return {
        id,
        name: id,
        kind: "vector",
        x,
        y,
        width,
        height,
        angle: 0,
        lockAspect: true,
        sourceWidth: width,
        sourceHeight: height,
        paths: paths.map((p) => ({
            closed: p.closed,
            points: p.points.map((q) => ({ x: q.x - x, y: q.y - y })),
        })),
        op: { ...defaultOperation("fill"), fillInterval: 1, ...op },
    };
}

const profile: MachineProfile = { ...defaultMachineProfile(), origin: "corner", returnHome: false };

function segmentDistance(p: Pt, a: Pt, b: Pt): number {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const l2 = dx * dx + dy * dy;
    const t = l2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2));
    return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function distanceToOutlines(p: Pt, paths: readonly LaserPath[]): number {
    let d = Infinity;
    for (const path of paths) {
        const pts = path.points;
        for (let i = 0; i < pts.length; i++)
            d = Math.min(d, segmentDistance(p, pts[i], pts[(i + 1) % pts.length]));
    }
    return d;
}

const isHorizontal = (l: Pt[]) => Math.abs(l[0].y - l[1].y) < 1e-9;
const isVertical = (l: Pt[]) => Math.abs(l[0].x - l[1].x) < 1e-9;

describe("cross-hatch and the turn per pass", () => {
    test("a cross adds a second set at +90°: twice the lines, half of them vertical", () => {
        const square = [rect(0, 0, 10, 10)];
        const single = fillPlan(square, { fillInterval: 1, fillAngle: 0 }, 0).hatch;
        const cross = fillPlan(square, { fillInterval: 1, fillAngle: 0, fillCross: true }, 0).hatch;
        expect(single).toHaveLength(10);
        expect(single.every(isHorizontal)).toBe(true);
        expect(cross).toHaveLength(20);
        expect(cross.filter(isHorizontal)).toHaveLength(10);
        expect(cross.filter(isVertical)).toHaveLength(10);
    });

    test("the angle turns by the step on each pass, with the object's own turn", () => {
        const op = { fillAngle: 10, fillAngleStep: 45, fillCross: true };
        expect(fillAngles(op, 5, 0)).toEqual([15, 105]);
        expect(fillAngles(op, 5, 2)).toEqual([105, 195]);
        expect(fillAngles({ fillAngle: 30 }, 0, 3)).toEqual([30]);
    });

    test("G-code: a cross pass burns both directions, a turned second pass another one", () => {
        const o = vector("sq", [rect(10, 10, 10, 10)], { fillCross: true, passes: 2, fillAngleStep: 45 });
        const job: LaserJobData = { version: 1, origin: "corner", objects: [o] };
        const plain: LaserJobData = {
            version: 1,
            origin: "corner",
            objects: [vector("sq", [rect(10, 10, 10, 10)])],
        };
        const cuts = (j: LaserJobData) => generateGcode(j, profile).lines.filter((l) => l.startsWith("G1"));
        // one pass of one direction: 10 lines; here two passes of two directions each
        expect(cuts(plain)).toHaveLength(10);
        expect(cuts(job).length).toBeGreaterThanOrEqual(38);
        // the second pass runs at 45°: both X and Y change on its cuts
        const g = generateGcode(job, profile).lines;
        expect(g.some((l) => /^G1 X[\d.]+ Y[\d.]+/.test(l))).toBe(true);
    });

    test("JCZ: the cross doubles the marks, the turned pass is worked out on its own", () => {
        const galvo: MachineProfile = { ...defaultMachineProfile(), controller: "jcz", origin: "center" };
        const marks = (op: Partial<LaserOperation>) =>
            jczProgram(
                { version: 1, origin: "center", objects: [vector("sq", [rect(-5, -5, 10, 10)], op)] },
                galvo,
            ).commands.filter((c) => c[0] === List.MarkTo).length;
        expect(marks({})).toBe(10);
        expect(marks({ fillCross: true })).toBe(20);
        expect(marks({ passes: 2 })).toBe(20);
        const turned = vector("sq", [rect(-5, -5, 10, 10)], { passes: 2, fillAngleStep: 90 });
        expect(burnPolylines(turned, undefined, 0).every(isHorizontal)).toBe(true);
        expect(burnPolylines(turned, undefined, 1).every(isVertical)).toBe(true);
    });
});

describe("edge offset", () => {
    test("no hatch point comes closer than the offset to any outline, hole included", () => {
        const paths = [
            rect(0, 0, 20, 12),
            {
                closed: true,
                points: [
                    { x: 8, y: 3 },
                    { x: 13, y: 6 },
                    { x: 8, y: 9 },
                ],
            },
        ];
        for (const angle of [0, 30, 90]) {
            const lines = hatchPaths(paths, 0.5, angle, { edgeOffset: 1 });
            expect(lines.length).toBeGreaterThan(10);
            for (const s of lines) {
                for (let k = 0; k <= 10; k++) {
                    const p = {
                        x: s.from.x + ((s.to.x - s.from.x) * k) / 10,
                        y: s.from.y + ((s.to.y - s.from.y) * k) / 10,
                    };
                    expect(distanceToOutlines(p, paths)).toBeGreaterThanOrEqual(1 - 1e-6);
                }
            }
        }
    });

    test("the lines start and end the offset inside a plain square", () => {
        const lines = hatchPaths([rect(0, 0, 10, 10)], 1, 0, { edgeOffset: 2 });
        // rows at 0.5 and 1.5 (and 8.5, 9.5) are nearer than 2 to the bottom and top
        expect(lines).toHaveLength(6);
        for (const s of lines) {
            expect(Math.min(s.from.x, s.to.x)).toBeCloseTo(2, 9);
            expect(Math.max(s.from.x, s.to.x)).toBeCloseTo(8, 9);
        }
    });
});

describe("line order", () => {
    test("one way: every line runs the same direction", () => {
        const two = hatchPaths([rect(0, 0, 10, 10)], 1, 0);
        const one = hatchPaths([rect(0, 0, 10, 10)], 1, 0, { unidirectional: true });
        expect(two.some((s) => s.to.x < s.from.x)).toBe(true);
        expect(one.every((s) => s.to.x > s.from.x)).toBe(true);
    });

    test("the outline after the hatch by default, before it when asked — for a plain shape", () => {
        const o = vector("r", [rect(0, 0, 10, 6)], { fillOutline: true });
        const after = burnPolylines(o, undefined);
        expect(after.slice(0, -1).every((l) => l.length === 2)).toBe(true);
        expect(after.at(-1)!.length).toBe(5);
        const first = burnPolylines(
            vector("r", [rect(0, 0, 10, 6)], { fillOutline: true, fillOutlineFirst: true }),
            undefined,
        );
        expect(first[0].length).toBe(5);
        expect(first.slice(1).every((l) => l.length === 2)).toBe(true);
        expect(first).toHaveLength(after.length);
    });
});

describe("gap stitching", () => {
    /** A square drawn as four loose strokes with `gap` between their ends. */
    function strokes(gap: number): LaserPath[] {
        const c: Pt[] = [
            { x: 0, y: 0 },
            { x: 10, y: 0 },
            { x: 10, y: 10 },
            { x: 0, y: 10 },
        ];
        const out: LaserPath[] = [];
        for (let i = 0; i < 4; i++) {
            const a = c[i];
            const b = c[(i + 1) % 4];
            const dx = (b.x - a.x) / 10;
            const dy = (b.y - a.y) / 10;
            // shortened at the end by the gap, and the second one drawn backwards
            const pts = [a, { x: b.x - dx * gap, y: b.y - dy * gap }];
            out.push({ closed: false, points: i === 1 ? pts.reverse() : pts });
        }
        return out;
    }

    test("ends within the tolerance are joined into a loop, then filled", () => {
        const { loops, open } = stitchPaths(strokes(0.05), 0.1);
        expect(loops).toHaveLength(1);
        expect(open).toHaveLength(0);
        expect(loops[0].points.length).toBeGreaterThanOrEqual(7);
        const plan = fillPlan(strokes(0.05), { fillInterval: 1, fillAngle: 0 }, 0);
        expect(plan.hatch).toHaveLength(10);
        expect(plan.open).toBe(0);
    });

    test("gaps wider than the tolerance are refused and reported, not closed by a line across", () => {
        const { loops, open } = stitchPaths(strokes(0.5), 0.1);
        expect(loops).toHaveLength(0);
        expect(open).toHaveLength(4);
        const plan = fillPlan(strokes(0.5), { fillInterval: 1, fillAngle: 0 }, 0);
        expect(plan.hatch).toHaveLength(0);
        expect(plan.open).toBe(4);
        // a wider tolerance closes it
        expect(stitchPaths(strokes(0.5), 0.6).loops).toHaveLength(1);
    });

    test("a single open stroke that comes back to its start is closed; one that does not stays open", () => {
        const almost = { closed: false, points: [...rect(0, 0, 5, 5).points, { x: 0.02, y: 0.03 }] };
        const hook = { closed: false, points: rect(10, 0, 5, 5).points };
        const { loops, open } = stitchPaths([almost, hook], 0.1);
        expect(loops).toHaveLength(1);
        expect(open).toHaveLength(1);
    });

    test("G-code warns about outlines no stitch could close", () => {
        const job: LaserJobData = {
            version: 1,
            origin: "corner",
            objects: [vector("u", [rect(0, 0, 10, 10, false)])],
        };
        expect(generateGcode(job, profile).warnings).toContain("laser.warn.openPaths");
    });
});

describe("hatch together", () => {
    test("a window drawn as its own object becomes a hole in the house's fill", () => {
        const house = vector("house", [
            {
                closed: true,
                points: [
                    { x: 0, y: 0 },
                    { x: 20, y: 0 },
                    { x: 20, y: 12 },
                    { x: 10, y: 20 },
                    { x: 0, y: 12 },
                ],
            },
        ]);
        const window = vector("window", [rect(6, 4, 8, 5)]);
        const job: LaserJobData = { version: 1, origin: "corner", objects: [house, window] };
        // apart, the window's own fill covers the hole too
        const apart = generateGcode(job, profile).lines;
        const merged = hatchTogether(job, ["house", "window"]);
        expect(merged).not.toBeUndefined();
        expect(job.objects).toHaveLength(1);
        expect(job.objects[0].id).toBe(merged!.id);
        expect(merged!.op.mode).toBe("fill");
        const lines = burnPolylines(merged!, undefined);
        expect(lines.length).toBeGreaterThan(20);
        // no hatch line passes through the window's inside
        for (const [a, b] of lines) {
            const y = a.y;
            if (y <= 4 || y >= 9) continue;
            const lo = Math.min(a.x, b.x);
            const hi = Math.max(a.x, b.x);
            expect(hi <= 6 + 1e-9 || lo >= 14 - 1e-9).toBe(true);
        }
        expect(generateGcode(job, profile).lines.length).toBeLessThan(apart.length);
    });
});

describe("stored jobs and materials", () => {
    test("a job stored before the new fields loads unchanged, the new ones round-trip", () => {
        const old = JSON.stringify({
            version: 1,
            origin: "corner",
            objects: [
                {
                    ...vector("a", [rect(0, 0, 5, 5)]),
                    op: { mode: "fill", fillInterval: 0.2, fillAngle: 15 },
                },
            ],
        });
        const job = parseLaserJob(old);
        const op = job.objects[0].op;
        expect([
            op.fillCross,
            op.fillAngleStep,
            op.fillEdgeOffset,
            op.fillStitch,
            op.fillUnidirectional,
        ]).toEqual([undefined, undefined, undefined, undefined, undefined]);
        expect(JSON.parse(stringifyLaserJob(job)).objects[0].op).not.toHaveProperty("fillCross");
        Object.assign(op, {
            fillCross: true,
            fillAngleStep: 30,
            fillEdgeOffset: 0.2,
            fillStitch: 0.3,
            fillOutlineFirst: true,
        });
        const back = parseLaserJob(stringifyLaserJob(job)).objects[0].op;
        expect(back).toMatchObject({
            fillCross: true,
            fillAngleStep: 30,
            fillEdgeOffset: 0.2,
            fillStitch: 0.3,
            fillOutlineFirst: true,
        });
    });

    test("a material keeps the hatch's new fields; an older one applies them as off", () => {
        const op: LaserOperation = {
            ...defaultOperation("fill"),
            fillCross: true,
            fillAngleStep: 45,
            fillEdgeOffset: 0.1,
            fillStitch: 0.25,
            fillOutline: true,
            fillUnidirectional: true,
        };
        const saved = parseMaterials(JSON.stringify([presetOf("Сталь", op)]));
        expect(saved[0]).toMatchObject({
            fillCross: true,
            fillAngleStep: 45,
            fillEdgeOffset: 0.1,
            fillStitch: 0.25,
            fillOutline: true,
            fillUnidirectional: true,
        });
        const target = defaultOperation("fill");
        applyMaterial(target, saved[0]);
        expect(target).toMatchObject({
            fillCross: true,
            fillAngleStep: 45,
            fillStitch: 0.25,
            fillUnidirectional: true,
        });
        const older = parseMaterials(JSON.stringify([{ name: "Old", mode: "fill", fillInterval: 0.05 }]));
        applyMaterial(target, older[0]);
        expect([target.fillCross, target.fillAngleStep, target.fillStitch]).toEqual([
            undefined,
            undefined,
            undefined,
        ]);
    });
});

describe(".ezd", () => {
    test("hatch 1 takes the cross bit, the per-mark turn and the edge offset", () => {
        const f = hatchArgs(0, 0.05, 30, { cross: true, angleStep: 15, edgeOffset: 0.2 });
        const n = (i: number) => {
            const v = new DataView(f[i].buffer, f[i].byteOffset, f[i].byteLength);
            return f[i].byteLength === 4 ? v.getInt32(0, true) : v.getFloat64(0, true);
        };
        expect(n(3) & HATCH_CROSS).toBe(HATCH_CROSS);
        expect([n(4), n(5), n(8), n(18)]).toEqual([0.2, 0.05, 30, 15]);
        expect(hatchArgs(0, 0.05, 30)[3]).toEqual(hatchArgs(0, 0.05, 30, { cross: false })[3]);
    });

    test("cross, turn and edge offset survive an export and import", () => {
        const galvo: MachineProfile = { ...defaultMachineProfile(), controller: "jcz", origin: "center" };
        const o = vector("h", [rect(-5, -5, 10, 10)], {
            fillCross: true,
            fillAngleStep: 20,
            fillEdgeOffset: 0.5,
        });
        const back = importEzd(exportEzd({ version: 1, origin: "center", objects: [o] }, galvo).bytes)!;
        expect(back.objects[0].op).toMatchObject({
            mode: "fill",
            fillCross: true,
            fillAngleStep: 20,
            fillEdgeOffset: 0.5,
        });
        expect(back.warnings).toEqual([]);
    });
});
