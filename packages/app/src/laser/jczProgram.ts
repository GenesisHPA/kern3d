// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.
//
// The job as LMC list commands for a JCZ galvo board. The command sequence (list header,
// per-layer settings in the fiber order, jumps with short/long delays, marks) follows the
// MIT-licensed MeerK40t balor driver and galvoplotter — see THIRD_PARTY_NOTICES.md.

import { apply, type Pt, transformPaths } from "./geometry";
import { fillPlan, fillPolylines, passesDiffer } from "./hatch";
import type { JczPen, JczSettings } from "./jczSettings";
import {
    type LaserImageObject,
    type LaserJobData,
    type LaserObject,
    objectMatrix,
    placement,
    withOrigin,
} from "./laserData";
import {
    GALVO_CENTER,
    GALVO_MAX,
    jumpTo,
    List,
    type LmcCommand,
    listDelay,
    markCurrent,
    markTo,
    qSwitchPeriod,
    speedWord,
} from "./lmc";
import { bedRect, type MachineProfile } from "./machineProfile";
import { orderPaths } from "./pathOrder";
import { type GrayImage, powerMap, resampleGray } from "./raster";
import { clipPolylineY, type RotaryStep } from "./rotary";
import type { Move } from "./toolpath";

/** Galvo units across one millimetre of the field (MeerK40t: 0xFFFF / lens size). */
export function galvosPerMm(jcz: JczSettings): number {
    return GALVO_MAX / jcz.field;
}

/**
 * Job millimetres to the board's two 16-bit galvo words: measured from the centre of the bed
 * (the field's centre, 0x8000), shifted by the field offset, turned by the field angle, the
 * channels swapped and reversed as the machine is wired, and scaled per channel. Outside the
 * field the words are clamped and `clipped` is set.
 */
export class GalvoMapper {
    private readonly cx: number;
    private readonly cy: number;
    private readonly cos: number;
    private readonly sin: number;
    private readonly k0: number;
    private readonly k1: number;
    clipped = false;

    constructor(
        profile: Pick<MachineProfile, "origin" | "bedWidth" | "bedHeight" | "jcz">,
        private readonly extra: Pt = { x: 0, y: 0 },
    ) {
        const bed = bedRect(profile);
        const j = profile.jcz;
        this.cx = (bed.minX + bed.maxX) / 2;
        this.cy = (bed.minY + bed.maxY) / 2;
        const a = (j.angle * Math.PI) / 180;
        this.cos = Math.cos(a);
        this.sin = Math.sin(a);
        const k = galvosPerMm(j);
        this.k0 = (k * j.scale0) / 100;
        this.k1 = (k * j.scale1) / 100;
        this.jcz = j;
    }

    private readonly jcz: JczSettings;

    /** The words of the job's zero: the bed's centre, where the galvo rests between runs. */
    zero(): [number, number] {
        return this.map({ x: this.cx, y: this.cy });
    }

    map(p: Pt): [number, number] {
        const j = this.jcz;
        const x0 = p.x - this.cx + j.offsetX + this.extra.x;
        const y0 = p.y - this.cy + j.offsetY + this.extra.y;
        const x = x0 * this.cos - y0 * this.sin;
        const y = x0 * this.sin + y0 * this.cos;
        let a = j.swapXY ? y : x;
        let b = j.swapXY ? x : y;
        if (j.negate0) a = -a;
        if (j.negate1) b = -b;
        return [this.word(GALVO_CENTER + a * this.k0), this.word(GALVO_CENTER + b * this.k1)];
    }

    private word(v: number): number {
        const r = Math.round(v);
        if (r < 0 || r > GALVO_MAX) this.clipped = true;
        return Math.max(0, Math.min(GALVO_MAX, r));
    }
}

/** Polylines to burn in job mm, one object's pass: outlines, hatch lines, or raster runs. */
export function burnPolylines(o: LaserObject, image: GrayImage | undefined, pass = 0): Pt[][] {
    if (o.kind === "image") return image === undefined ? [] : rasterRuns(o, image);
    const paths = transformPaths(o.paths, objectMatrix(o));
    if (o.op.mode === "fill") return fillPolylines(paths, o.op, o.angle, pass);
    return orderPaths(paths);
}

/** The polylines of each pass: worked out once, or per pass when the hatch turns between them. */
export function passPolylines(o: LaserObject, image: GrayImage | undefined): (pass: number) => Pt[][] {
    const first = burnPolylines(o, image, 0);
    if (!passesDiffer(o.op)) return () => first;
    return (pass) => (pass === 0 ? first : burnPolylines(o, image, pass));
}

/** How many open paths of a fill no stitch closed (left unfilled). */
export function openFillPaths(o: LaserObject): number {
    if (o.kind !== "vector" || o.op.mode !== "fill") return 0;
    return fillPlan(transformPaths(o.paths, objectMatrix(o)), { ...o.op, fillOutline: false }, o.angle).open;
}

/**
 * A picture on a galvo: line by line, alternating direction, each run of burnt pixels one
 * mark. The board takes no per-pixel power, so a grayscale setting is engraved dithered.
 */
function rasterRuns(o: LaserImageObject, image: GrayImage): Pt[][] {
    const r = o.op.raster;
    const cols = Math.max(1, Math.round(o.width * r.resolution));
    const rows = Math.max(1, Math.round(o.height * r.resolution));
    const px = o.width / cols;
    const py = o.height / rows;
    const settings = r.mode === "grayscale" ? { ...r, mode: "dither" as const } : r;
    const power = powerMap(resampleGray(image, cols, rows), settings);
    const m = placement(o);
    const runs: Pt[][] = [];
    let line = 0;
    for (let k = 0; k < rows; k++) {
        const row = rows - 1 - k;
        const y = (k + 0.5) * py;
        const rowRuns: [number, number][] = [];
        let start = -1;
        for (let c = 0; c <= cols; c++) {
            const on = c < cols && power[row * cols + c] > 0;
            if (on && start < 0) start = c;
            if (!on && start >= 0) {
                rowRuns.push([start, c]);
                start = -1;
            }
        }
        if (rowRuns.length === 0) continue;
        const forward = line++ % 2 === 0;
        if (!forward) rowRuns.reverse();
        for (const [c0, c1] of rowRuns) {
            const a = apply(m, { x: (forward ? c0 : c1) * px, y });
            const b = apply(m, { x: (forward ? c1 : c0) * px, y });
            runs.push([a, b]);
        }
    }
    return runs;
}

export function penOf(jcz: JczSettings, name: string): JczPen {
    return jcz.pens.find((p) => p.name === name) ?? jcz.pens[0];
}

export interface JczProgram {
    commands: LmcCommand[];
    /** Estimated marking time, s. */
    seconds: number;
    warnings: string[];
    /** What the head does, move by move, as the board runs `commands`. */
    timeline: JczTimeline;
}

/**
 * The program's jumps and marks in job millimetres (the preview's coordinates; a chuck stop's
 * band where it lies on the flat layout), in the board's order, each with the time it takes
 * on the board — what the beam over the preview follows.
 */
export interface JczTimeline {
    moves: Move[];
    /** Seconds per move: its length at the jump or mark speed plus the delays the board waits. */
    durations: number[];
    /** How many list commands are written when the move is done (which list carries it). */
    commandEnd: number[];
}

/** Writes jumps and marks, keeping the last galvo position the distance words need. */
class ListWriter {
    readonly commands: LmcCommand[] = [];
    x = GALVO_CENTER;
    y = GALVO_CENTER;
    private jumpDelay: number | undefined;

    constructor(private readonly jcz: JczSettings) {}

    push(c: LmcCommand) {
        this.commands.push(c);
    }

    /** The jump's delay, µs (0 when the galvo is there already). */
    jump(x: number, y: number): number {
        if (x === this.x && y === this.y) return 0;
        const long = Math.hypot(x - this.x, y - this.y) / galvosPerMm(this.jcz) > this.jcz.jumpLongDistance;
        const delay = long ? this.jcz.jumpDelayLong : this.jcz.jumpDelayShort;
        if (delay !== this.jumpDelay) {
            this.jumpDelay = delay;
            this.commands.push(listDelay(List.JumpDelay, delay));
        }
        this.commands.push(jumpTo(x, y, this.x, this.y));
        this.x = x;
        this.y = y;
        return delay;
    }

    mark(x: number, y: number) {
        if (x === this.x && y === this.y) return;
        this.commands.push(markTo(x, y, this.x, this.y));
        this.x = x;
        this.y = y;
    }
}

/** A pen's settings in the fiber order of the reference: pulse width, current, Q-switch, speed, delays. */
function settingsCommands(o: LaserObject, jcz: JczSettings): LmcCommand[] {
    const pen = penOf(jcz, o.op.pen);
    const k = galvosPerMm(jcz);
    const commands: LmcCommand[] = [];
    if (pen.pulseWidth > 0) commands.push([List.FiberYLPMPulseWidth, pen.pulseWidth]);
    commands.push(
        [List.MarkCurrent, markCurrent(o.op.power)],
        [List.QSwitchPeriod, qSwitchPeriod(o.op.frequency)],
        [List.MarkSpeed, speedWord(o.op.speed / 60, k)],
        listDelay(List.LaserOnDelay, pen.laserOnDelay),
        listDelay(List.LaserOffDelay, pen.laserOffDelay),
        listDelay(List.PolygonDelay, pen.polygonDelay),
    );
    return commands;
}

/**
 * The marking program: the list header of the reference's program mode (ready, the fiber MO
 * open delay, the laser port, the jump speed), then per visible object its settings and its
 * passes as jumps and marks, and the end of the list. The time counts marks at the object's
 * speed, jumps at the jump speed from where the galvo rests (the field's centre), and the
 * delays: laser on and off per line, the polygon delay at each corner, the jump delay.
 */
export function jczProgram(
    stored: LaserJobData,
    profile: MachineProfile,
    images: ReadonlyMap<string, GrayImage> = new Map(),
    /** A stop of the rotary chuck: only its band / objects, shifted onto the field's centre line. */
    step?: RotaryStep,
): JczProgram {
    const job = withOrigin(stored, profile);
    const jcz = profile.jcz;
    const mapper = new GalvoMapper(profile);
    const w = new ListWriter(jcz);
    const warnings: string[] = [];
    const timeline: JczTimeline = { moves: [], durations: [], commandEnd: [] };
    const record = (move: Move, seconds: number) => {
        timeline.moves.push(move);
        timeline.durations.push(seconds);
        timeline.commandEnd.push(w.commands.length);
    };
    w.push([List.ReadyMark]);
    if (jcz.openMoDelay > 0) w.push([List.DelayTime, Math.round(jcz.openMoDelay * 100)]);
    w.push([List.WritePort, 1 << jcz.laserPin]);
    w.push([List.JumpSpeed, speedWord(jcz.jumpSpeed, galvosPerMm(jcz))]);
    const bed = bedRect(profile);
    let head: Pt = { x: (bed.minX + bed.maxX) / 2, y: (bed.minY + bed.maxY) / 2 };
    const shiftY = step?.shiftY ?? 0;
    const galvo = (p: Pt) => mapper.map(shiftY === 0 ? p : { x: p.x, y: p.y + shiftY });
    for (const o of job.objects) {
        if (o.hidden) continue;
        if (step?.objects !== undefined && !step.objects.has(o.id)) continue;
        const image = o.kind === "image" ? images.get(o.id) : undefined;
        if (o.kind === "image" && image === undefined) {
            if (!warnings.includes("laser.warn.imageMissing")) warnings.push("laser.warn.imageMissing");
            continue;
        }
        for (const c of settingsCommands(o, jcz)) w.push(c);
        const pen = penOf(jcz, o.op.pen);
        const speed = Math.max(1e-6, o.op.speed / 60);
        const linesOf = passPolylines(o, image);
        if (openFillPaths(o) > 0 && !warnings.includes("laser.warn.openPaths"))
            warnings.push("laser.warn.openPaths");
        for (let pass = 0; pass < Math.max(1, o.op.passes); pass++) {
            for (const line of bandLines(linesOf(pass), step)) {
                if (line.length < 2) continue;
                const [sx, sy] = galvo(line[0]);
                const jumpDelay = w.jump(sx, sy);
                const jump = Math.hypot(line[0].x - head.x, line[0].y - head.y);
                if (jump > 0 || jumpDelay > 0)
                    record(
                        {
                            x0: head.x,
                            y0: head.y,
                            x1: line[0].x,
                            y1: line[0].y,
                            rapid: true,
                            power: 0,
                            feed: jcz.jumpSpeed * 60,
                        },
                        jump / jcz.jumpSpeed + jumpDelay / 1e6,
                    );
                const last = line.length - 1;
                for (let i = 1; i <= last; i++) {
                    const [x, y] = galvo(line[i]);
                    w.mark(x, y);
                    const a = line[i - 1];
                    const b = line[i];
                    // the laser comes on before the first mark, goes off after the last, waits at each corner
                    const delay =
                        (i === 1 ? pen.laserOnDelay : 0) +
                        (i === last ? pen.laserOffDelay : pen.polygonDelay);
                    record(
                        {
                            x0: a.x,
                            y0: a.y,
                            x1: b.x,
                            y1: b.y,
                            rapid: false,
                            power: o.op.power,
                            feed: o.op.speed,
                        },
                        Math.hypot(b.x - a.x, b.y - a.y) / speed + delay / 1e6,
                    );
                }
                head = line[last];
            }
        }
    }
    w.push([List.EndOfList]);
    if (mapper.clipped) warnings.push("laser.warn.outsideField");
    const seconds = timeline.durations.reduce((t, d) => t + d, 0);
    return { commands: w.commands, seconds, warnings, timeline };
}

/** The burn lines of one chuck stop: cut to its band (still where it lies on the flat layout). */
function bandLines(lines: Pt[][], step: RotaryStep | undefined): Pt[][] {
    if (step?.clipY === undefined) return lines;
    const [from, to] = step.clipY;
    return lines.flatMap((l) => clipPolylineY(l, from, to));
}

/**
 * The time at the end of each of the board's lists (`perList` commands each) when `timelines`
 * run one after the other (a rotary job's stops): the beam is never past the end of the
 * lists the board has been handed.
 */
export function listEndTimes(
    timelines: readonly JczTimeline[],
    commandCounts: readonly number[],
    perList: number,
): number[] {
    const ends: number[] = [];
    let t0 = 0;
    timelines.forEach((tl, k) => {
        const lists = Math.ceil(commandCounts[k] / perList);
        let i = 0;
        let t = t0;
        for (let list = 1; list <= lists; list++) {
            const upTo = list * perList;
            while (i < tl.moves.length && tl.commandEnd[i] <= upTo) t += tl.durations[i++];
            ends.push(t);
        }
        t0 = t;
    });
    return ends;
}

/**
 * One round of the red pointer along `paths` (job mm), in the reference's light mode: the
 * light off for the jump to each path's start, on along the path (jumps, the laser never
 * fires), shifted by the pointer's offset from the laser.
 */
export function jczLightRound(paths: readonly Pt[][], profile: MachineProfile): LmcCommand[] {
    const jcz = profile.jcz;
    const mapper = new GalvoMapper(profile, { x: jcz.lightOffsetX, y: jcz.lightOffsetY });
    const w = new ListWriter(jcz);
    const light = 1 << jcz.lightPin;
    for (const path of paths) {
        if (path.length < 2) continue;
        w.push([List.WritePort, 0]);
        const [sx, sy] = mapper.map(path[0]);
        w.jump(sx, sy);
        w.push([List.WritePort, light]);
        for (const p of path.slice(1)) {
            const [x, y] = mapper.map(p);
            w.jump(x, y);
        }
    }
    return w.commands;
}

/** The start of a light list: ready, the light on, the pointer's speed. */
export function jczLightHeader(profile: MachineProfile): LmcCommand[] {
    const jcz = profile.jcz;
    return [
        [List.ReadyMark],
        [List.WritePort, 1 << jcz.lightPin],
        [List.JumpSpeed, speedWord(jcz.lightSpeed, galvosPerMm(jcz))],
    ];
}
