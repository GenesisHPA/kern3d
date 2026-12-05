// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { describe, expect, test } from "@rstest/core";
import { generateGcode } from "../../src/laser/gcode";
import type { Pt } from "../../src/laser/geometry";
import { fillPolylines } from "../../src/laser/hatch";
import { GalvoMapper, jczProgram, listEndTimes } from "../../src/laser/jczProgram";
import { BeamAnimation, type BeamProgress } from "../../src/laser/laserBeam";
import {
    defaultOperation,
    type LaserJobData,
    type LaserOperation,
    type LaserVectorObject,
} from "../../src/laser/laserData";
import { List, LMC_LIST_COMMANDS } from "../../src/laser/lmc";
import { defaultMachineProfile, type MachineProfile } from "../../src/laser/machineProfile";
import { type Move, moveTimes, parseToolpath } from "../../src/laser/toolpath";

const SVG_NS = "http://www.w3.org/2000/svg";

function square(op: Partial<LaserOperation>, x = -5, y = -5, size = 10): LaserVectorObject {
    return {
        id: "sq",
        name: "sq",
        kind: "vector",
        x,
        y,
        width: size,
        height: size,
        angle: 0,
        lockAspect: true,
        sourceWidth: 1,
        sourceHeight: 1,
        paths: [
            {
                closed: true,
                points: [
                    { x: 0, y: 0 },
                    { x: 1, y: 0 },
                    { x: 1, y: 1 },
                    { x: 0, y: 1 },
                ],
            },
        ],
        op: { ...defaultOperation("fill"), speed: 60000, fillInterval: 0.5, ...op },
    };
}

function galvo(origin: "center" | "corner" = "center"): MachineProfile {
    const p = defaultMachineProfile();
    return {
        ...p,
        controller: "jcz",
        origin,
        bedWidth: 150,
        bedHeight: 150,
        jcz: { ...p.jcz, field: 150, swapXY: false },
    };
}

function job(o: LaserVectorObject, origin: "center" | "corner" = "center"): LaserJobData {
    return { version: 1, origin, objects: [o] };
}

/** The beam's point, the lit path count and the progress it reported. */
function watch() {
    const parent = document.createElementNS(SVG_NS, "g") as SVGGElement;
    const seen: BeamProgress[] = [];
    const beam = new BeamAnimation(parent, (p) => seen.push(p));
    const point = (): Pt => {
        const c = parent.querySelectorAll("circle")[1];
        return { x: Number(c.getAttribute("cx")), y: Number(c.getAttribute("cy")) };
    };
    const internals = beam as unknown as { lastFrame: number; tick(): void; render(): void; t: number };
    /** Lets `seconds` of wall time pass in one frame. */
    const advance = (seconds: number) => {
        internals.lastFrame = performance.now() - seconds * 1000;
        internals.tick();
    };
    return { beam, seen, point, advance, internals, parent };
}

/** Where the head is `t` seconds into `moves` timed by `durations`. */
function headAt(moves: readonly Move[], durations: ArrayLike<number>, t: number): Pt {
    let start = 0;
    for (let i = 0; i < moves.length; i++) {
        const d = durations[i];
        if (t <= start + d || i === moves.length - 1) {
            const f = d > 0 ? Math.min(1, Math.max(0, (t - start) / d)) : 1;
            const m = moves[i];
            return { x: m.x0 + (m.x1 - m.x0) * f, y: m.y0 + (m.y1 - m.y0) * f };
        }
        start += d;
    }
    return { x: 0, y: 0 };
}

const cases: [string, Partial<LaserOperation>][] = [
    ["zig-zag", {}],
    ["one way", { fillUnidirectional: true }],
    ["at 30°", { fillAngle: 30 }],
    ["cross-hatch, outline", { fillCross: true, fillOutline: true }],
    ["two passes turning 90°", { passes: 2, fillAngleStep: 90 }],
];

describe("galvo timeline: the moves the board makes", () => {
    test.each(cases)("%s: the marks are the program's MarkTo words, in order", (_name, op) => {
        const profile = galvo();
        const program = jczProgram(job(square(op)), profile);
        const { moves, durations, commandEnd } = program.timeline;
        const mapper = new GalvoMapper(profile);
        const words = program.commands.filter((c) => c[0] === List.MarkTo || c[0] === List.JumpTo);
        const recorded = moves.filter((m) => Math.hypot(m.x1 - m.x0, m.y1 - m.y0) > 1e-6);
        expect(recorded.length).toBe(words.length);
        recorded.forEach((m, i) => {
            expect(words[i][0]).toBe(m.rapid ? List.JumpTo : List.MarkTo);
            expect(words[i].slice(1, 3)).toEqual(mapper.map({ x: m.x1, y: m.y1 }));
        });
        // each move is carried by the command it was written with
        moves.forEach((m, i) => {
            if (Math.hypot(m.x1 - m.x0, m.y1 - m.y0) <= 1e-6) return;
            const c = program.commands[commandEnd[i] - 1];
            expect(c[0]).toBe(m.rapid ? List.JumpTo : List.MarkTo);
        });
        // the time is the moves' time
        const sum = durations.reduce((a, d) => a + d, 0);
        expect(sum).toBeCloseTo(program.seconds, 9);
    });

    test("zig-zag: each hatch line is marked the other way from the one before, jumps between", () => {
        const program = jczProgram(job(square({})), galvo());
        const marks = program.timeline.moves.filter((m) => !m.rapid);
        expect(marks.length).toBe(20);
        for (let i = 1; i < marks.length; i++) {
            expect(Math.sign(marks[i].x1 - marks[i].x0)).toBe(-Math.sign(marks[i - 1].x1 - marks[i - 1].x0));
            expect(marks[i].y0).toBeGreaterThan(marks[i - 1].y0);
        }
        const all = program.timeline.moves;
        for (let i = 0; i < all.length; i++) expect(all[i].rapid).toBe(i % 2 === 0);
    });

    test("the marks follow the fill plan exactly (direction, order, passes)", () => {
        const o = square({ passes: 2, fillAngleStep: 45, fillCross: true });
        const program = jczProgram(job(o), galvo());
        const marks = program.timeline.moves.filter((m) => !m.rapid);
        const paths = [
            {
                closed: true,
                points: o.paths[0].points.map((p) => ({ x: o.x + p.x * o.width, y: o.y + p.y * o.height })),
            },
        ];
        const expected = [0, 1].flatMap((pass) => fillPolylines(paths, o.op, 0, pass));
        const segments = expected.flatMap((l) => l.slice(1).map((b, i) => [l[i], b]));
        expect(marks.length).toBe(segments.length);
        marks.forEach((m, i) => {
            expect(m.x0).toBeCloseTo(segments[i][0].x, 6);
            expect(m.y0).toBeCloseTo(segments[i][0].y, 6);
            expect(m.x1).toBeCloseTo(segments[i][1].x, 6);
            expect(m.y1).toBeCloseTo(segments[i][1].y, 6);
        });
    });

    test("time model: marks at the mark speed, jumps at the jump speed, the delays per line", () => {
        const profile = galvo();
        const program = jczProgram(job(square({ speed: 30000 })), profile);
        const pen = profile.jcz.pens[0];
        const { moves, durations } = program.timeline;
        const mark = moves.findIndex((m) => !m.rapid);
        // a 10 mm hatch line at 500 mm/s with the laser on and off delays
        const len = Math.hypot(moves[mark].x1 - moves[mark].x0, moves[mark].y1 - moves[mark].y0);
        expect(durations[mark]).toBeCloseTo(len / 500 + (pen.laserOnDelay + pen.laserOffDelay) / 1e6, 9);
        const jump = moves.findIndex((m, i) => m.rapid && i > 0);
        const jl = Math.hypot(moves[jump].x1 - moves[jump].x0, moves[jump].y1 - moves[jump].y0);
        expect(durations[jump]).toBeCloseTo(jl / profile.jcz.jumpSpeed + profile.jcz.jumpDelayShort / 1e6, 9);
    });

    test("the galvo starts from the field's centre, whichever the origin", () => {
        const program = jczProgram(job(square({}, 70, 70), "corner"), galvo("corner"));
        const first = program.timeline.moves[0];
        expect(first.rapid).toBe(true);
        expect([first.x0, first.y0]).toEqual([75, 75]);
    });

    test("list end times: the time of the last move each list carries", () => {
        const timeline = {
            moves: [] as Move[],
            durations: [1, 2, 3, 4],
            commandEnd: [10, LMC_LIST_COMMANDS, LMC_LIST_COMMANDS + 1, 2 * LMC_LIST_COMMANDS + 5],
        };
        timeline.moves = timeline.durations.map(() => ({
            x0: 0,
            y0: 0,
            x1: 1,
            y1: 0,
            rapid: false,
            power: 1,
            feed: 1,
        }));
        expect(listEndTimes([timeline], [2 * LMC_LIST_COMMANDS + 6], LMC_LIST_COMMANDS)).toEqual([3, 6, 10]);
        // a second program (a rotary stop) runs on from the end of the first
        expect(
            listEndTimes(
                [timeline, timeline],
                [3 * LMC_LIST_COMMANDS, 3 * LMC_LIST_COMMANDS],
                LMC_LIST_COMMANDS,
            ),
        ).toEqual([3, 6, 10, 13, 16, 20]);
    });
});

describe("the beam over a hatch job", () => {
    test("JCZ: the point is where the board's program has the galvo, all along the job", () => {
        const program = jczProgram(job(square({ fillAngle: 30, fillCross: true })), galvo());
        const { moves, durations } = program.timeline;
        const { beam, point, seen, advance, internals } = watch();
        beam.start(moves, durations, "time");
        const total = program.seconds;
        const steps = 37;
        let t = 0;
        let last = 0;
        for (let k = 0; k < steps; k++) {
            advance(total / steps / 1.5);
            t += total / steps / 1.5;
            // the frames' own clock runs a hair past the test's
            const now = internals.t;
            expect(now).toBeGreaterThanOrEqual(t - 1e-9);
            expect(now - t).toBeLessThan(0.01);
            const want = headAt(moves, durations, now);
            expect(point().x).toBeCloseTo(want.x, 2);
            expect(point().y).toBeCloseTo(want.y, 2);
            const p = seen.at(-1)!;
            expect(p.fraction).toBeGreaterThanOrEqual(last);
            expect(p.fraction).toBeCloseTo(now / total, 9);
            expect(p.remaining).toBeCloseTo(total - now, 9);
            last = p.fraction;
        }
        beam.dispose();
    });

    test("JCZ: held at the end of the lists the board has, by the lists' own times", () => {
        const program = jczProgram(job(square({ fillInterval: 0.02 })), galvo());
        const { moves, durations } = program.timeline;
        const listCount = Math.ceil(program.commands.length / LMC_LIST_COMMANDS);
        expect(listCount).toBeGreaterThan(2);
        const ends = listEndTimes([program.timeline], [program.commands.length], LMC_LIST_COMMANDS);
        const { beam, seen, advance } = watch();
        beam.start(moves, durations, "time", ends);
        beam.lists(1, listCount);
        advance(1000);
        expect(seen.at(-1)!.fraction * program.seconds).toBeCloseTo(ends[0], 6);
        beam.lists(listCount, listCount);
        advance(1000);
        expect(seen.at(-1)!.fraction).toBeCloseTo(1, 6);
        beam.dispose();
    });

    test("GRBL: a report on the next hatch line lands there, even after the beam ran on", () => {
        const profile: MachineProfile = { ...defaultMachineProfile(), origin: "corner" };
        const gcode = generateGcode(
            job(square({ fillInterval: 0.1, speed: 6000 }, 20, 20), "corner"),
            profile,
        );
        const moves = parseToolpath(gcode.lines, profile.rapid);
        const durations = moveTimes(moves, profile);
        const burns = moves.filter((m) => m.power > 0);
        const { beam, point, advance, internals, parent } = watch();
        beam.start(moves, durations, "position");
        // the head halfway along the 5th hatch line
        const line5 = burns[4];
        beam.position({ x: (line5.x0 + line5.x1) / 2, y: line5.y0 });
        // no report for a while: the beam runs on, its lead past the report
        advance(0.2);
        advance(0.2);
        const ahead = internals.t;
        // the head reports a point on the 6th line, half a millimetre in
        const line6 = burns[5];
        const at = { x: line6.x0 + 0.5 * Math.sign(line6.x1 - line6.x0), y: line6.y0 };
        const i6 = moves.indexOf(line6);
        const start6 = Array.from(durations.slice(0, i6)).reduce((x, d) => x + d, 0);
        // the beam had gone past that point (onto a later line)
        expect(ahead).toBeGreaterThan(start6 + durations[i6]);
        beam.position(at);
        internals.render();
        expect(point().x).toBeCloseTo(at.x, 3);
        expect(point().y).toBeCloseTo(at.y, 3);
        expect(internals.t).toBeLessThan(ahead);
        // the lines lit too early are dark again: five full lines and the one being marked
        const lit =
            [...parent.querySelectorAll("path")]
                .map((p) => p.getAttribute("d") ?? "")
                .join("")
                .split("M").length - 1;
        expect(lit).toBe(6);
        beam.dispose();
    });

    test("GRBL: between reports the point runs along the planner's timing", () => {
        const profile: MachineProfile = { ...defaultMachineProfile(), origin: "corner" };
        const gcode = generateGcode(job(square({ fillInterval: 1, speed: 1200 }, 20, 20), "corner"), profile);
        const moves = parseToolpath(gcode.lines, profile.rapid);
        const durations = moveTimes(moves, profile);
        const { beam, point, advance } = watch();
        beam.start(moves, durations, "position");
        beam.position({ x: moves[0].x0, y: moves[0].y0 });
        advance(0.2);
        const want = headAt(moves, durations, 0.2);
        expect(point().x).toBeCloseTo(want.x, 3);
        expect(point().y).toBeCloseTo(want.y, 3);
        beam.dispose();
    });
});
