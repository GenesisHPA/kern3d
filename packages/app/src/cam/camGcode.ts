// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { fitArcs } from "./arcFit";
import { withoutSpindle } from "./camRun";
import { type CamTool, isKnife } from "./camTools";
import { knifeCanDo } from "./dragKnife";
import {
    activeRotary,
    indexAngles,
    isRotaryKind,
    nearestTurn,
    type RotarySettings,
    radiusOf,
    rotaryOpMoves,
    sideMoves,
} from "./rotary";
import { guardRapids, type StockBox, StockMap } from "./stockMap";
import type { HeightField } from "./surface3d";
import { type CamOperation, cutData, type Heights, type MillMove, operationMoves } from "./toolpath";

/** The milling machine: what the G-code may use. */
export interface MillMachine {
    /** GRBL has no tool changer: a change is a pause (M0) to swap by hand, then re-zero Z. */
    toolChange: "pause" | "m6";
    /** The controller's G-code dialect (see `POSTS`). */
    post: PostKind;
    /** Air blast / coolant per operation: M7 (mist / air) or M8 (flood); off — none. */
    air: "off" | "m7" | "m8";
    /** Wait after starting the spindle, s. */
    spindleDelay: number;
    /** Rapid speed for the time estimate, mm/min. */
    rapidFeed: number;
    heights: Heights;
    /** Work area, mm (a warning when the paths leave it). */
    width: number;
    depth: number;
    height: number;
    coolant: boolean;
    /** Runs of cuts on a circle written as G2/G3 (within 0.005 mm); undefined — on. */
    arcs?: boolean;
    /** The 4th (rotary) axis A (`rotary.ts`); undefined or off — a 3-axis job. */
    rotary?: RotarySettings;
}

export function defaultMillMachine(): MillMachine {
    return {
        toolChange: "pause",
        post: "grbl",
        air: "off",
        spindleDelay: 3,
        rapidFeed: 3000,
        heights: { safeZ: 5, clearance: 1 },
        width: 300,
        depth: 200,
        height: 60,
        coolant: false,
    };
}

export const POST_KINDS = ["grbl", "mach3", "linuxcnc"] as const;
export type PostKind = (typeof POST_KINDS)[number];

/**
 * What differs between controllers. GRBL: no tool changer (M6 ignored), no tool length
 * offsets. Mach3 (and the LAN motion boards it drives): M6 runs the change macro, G43 Hn takes
 * the tool's length. LinuxCNC: the same, the program wrapped in %.
 */
interface Post {
    begin: string[];
    end: string[];
    lengthOffset: boolean;
}
const POSTS: Record<PostKind, Post> = {
    grbl: { begin: [], end: ["M30"], lengthOffset: false },
    mach3: { begin: ["G40 G49 G80"], end: ["M30"], lengthOffset: true },
    linuxcnc: { begin: ["%", "G40 G49 G80 G64 P0.01"], end: ["M2", "%"], lengthOffset: true },
};

export interface MillProgram {
    gcode: string;
    /** Every operation's moves, for the preview. */
    moves: { op: CamOperation; tool: CamTool; moves: MillMove[] }[];
    /** Estimated run time, s (feeds as given, no acceleration). */
    seconds: number;
    /**
     * Operations left out, with why: no tool, nothing to cut, a knife asked to do what it cannot
     * (a pocket, drilling…), a milling cutter in a job that has a knife in it.
     */
    skipped: { op: CamOperation; reason: SkipReason }[];
    /** The job cuts with a drag knife: nothing in it starts the spindle, coolant or air. */
    knife: boolean;
    bounds: { minX: number; minY: number; minZ: number; maxX: number; maxY: number };
    /**
     * Rapids an operation planned through material (its idea of the stock left before it was
     * wrong) that were made safe — lifted over it, or down at the plunge feed into it.
     */
    madeSafe: number;
}

export type SkipReason = "noTool" | "noGeometry" | "knifeOp" | "knifeJob" | "noRotary";

/**
 * Whether a job cuts with a drag knife: any shown operation with a knife. Then the machine carries
 * the knife where the spindle goes, so the whole program is a knife's — the spindle never starts.
 */
export function isKnifeJob(ops: readonly CamOperation[], tools: readonly CamTool[]): boolean {
    return ops.some((op) => op.hidden !== true && isKnife(tools.find((x) => x.id === op.toolId)));
}

function f(v: number): string {
    const s = (Math.round(v * 1000) / 1000).toFixed(3).replace(/\.?0+$/, "");
    return s === "-0" ? "0" : s;
}

/** An inverse-time F (1 / minutes): small numbers, five places, never 0. */
function fInverse(v: number): string {
    const s = Math.max(1e-5, Math.round(v * 1e5) / 1e5)
        .toFixed(5)
        .replace(/\.?0+$/, "");
    return s;
}

/** The job as G-code (G21 mm, G90 absolute, the work's top at Z0) with the moves and an estimate. */
export function millProgram(
    ops: readonly CamOperation[],
    tools: readonly CamTool[],
    m: MillMachine,
    /** The part's surface for 3D operations (from the body the job was read from). */
    surface?: HeightField,
    /**
     * The stock: every rapid is checked against the material the moves before it have left
     * (undefined — the surface's box if there is one, else no check).
     */
    stock?: StockBox,
    /**
     * A 4th-axis job's part, seen from above at a side's angle (`rotary.ts` `sideSurface`): the
     * surface its 3D operations follow at each indexed side.
     */
    surfaceAt?: (deg: number) => HeightField | undefined,
): MillProgram {
    const post = POSTS[m.post] ?? POSTS.grbl;
    const knife = isKnifeJob(ops, tools);
    const rot = knife ? undefined : activeRotary(m.rotary);
    // a rotary job's Z0 is on the axis: the safe height is over the stock's radius
    const safeTop = rot ? rot.diameter / 2 + m.heights.safeZ : m.heights.safeZ;
    const out: string[] = [
        ...post.begin,
        `(Kern3D milling, ${m.post})`,
        ...(knife ? ["(drag knife: the spindle stays off)"] : []),
        ...(rot
            ? [
                  `(4th axis A along ${rot.axis.toUpperCase()}: Z0 on the axis, A in degrees${rot.reverse ? ", reversed" : ""})`,
              ]
            : []),
        "G21 G90 G17 G94",
        ...(knife ? ["M5"] : []),
        `G0 Z${f(safeTop)}`,
        ...(rot ? ["G0 A0"] : []),
    ];
    const moves: MillProgram["moves"] = [];
    const skipped: MillProgram["skipped"] = [];
    let seconds = 0;
    let tool: CamTool | undefined;
    let pos = { x: 0, y: 0, z: safeTop, a: 0 };
    // G93 (inverse time) on: left (G94) before any move that does not turn A
    let inverse = false;
    const b = { minX: Infinity, minY: Infinity, minZ: 0, maxX: -Infinity, maxY: -Infinity };
    // the material as the program leaves it, move by move: no rapid goes through it
    const box: StockBox | undefined =
        stock ??
        (surface && {
            minX: surface.minX,
            minY: surface.minY,
            width: (surface.cols - 1) * surface.cell,
            height: (surface.rows - 1) * surface.cell,
            top: surface.top,
            bottom: surface.bottom,
        });
    // (a rotary job's material is a turning cylinder: the rapids are kept over its radius instead)
    const map = !knife && box && !rot ? new StockMap(box) : undefined;
    let madeSafe = 0;
    for (const op of ops) {
        if (op.hidden === true) continue;
        const t = tools.find((x) => x.id === op.toolId);
        if (t === undefined) {
            skipped.push({ op, reason: "noTool" });
            continue;
        }
        if (knife && !isKnife(t)) {
            skipped.push({ op, reason: "knifeJob" });
            continue;
        }
        if (knife && !knifeCanDo(op.kind)) {
            skipped.push({ op, reason: "knifeOp" });
            continue;
        }
        if (isRotaryKind(op.kind) && !rot) {
            skipped.push({ op, reason: "noRotary" });
            continue;
        }
        let list = rot
            ? isRotaryKind(op.kind)
                ? rotaryOpMoves(op, t, m.heights, rot)
                : // indexed (3+1): the operation once per side, the part turned there
                  indexAngles(op).flatMap((deg) =>
                      sideMoves(operationMoves(op, t, m.heights, surfaceAt?.(deg)), rot, m.heights, deg),
                  )
            : operationMoves(op, t, m.heights, surface, map);
        // every operation ends up at the safe height (a pocket's last ring may leave the cutter
        // down, staying for a next ring that did not come)
        const end = list.at(-1);
        if (end && end.z < safeTop - 1e-9)
            list.push({ type: "rapid", x: end.x, y: end.y, z: safeTop, a: end.a });
        if (map && !isKnife(t)) {
            const safe = guardRapids(list, pos, t, map, m.heights.clearance);
            list = safe.moves;
            madeSafe += safe.fixed;
        }
        if (list.length === 0) {
            skipped.push({ op, reason: "noGeometry" });
            continue;
        }
        const c = cutData(op, t);
        out.push(
            "",
            `(${op.name.replace(/[()]/g, "")} — T${t.number} ${t.name.replace(/[()]/g, "")} ${knife ? "knife" : `Ø${f(t.diameter)}`})`,
        );
        if (tool?.id !== t.id) {
            if (tool !== undefined) out.push("M5", `G0 Z${f(safeTop)}`);
            if (post.lengthOffset) out.push(`T${t.number} M6 G43 H${t.number}`);
            else if (m.toolChange === "m6") out.push(`T${t.number} M6`);
            else if (tool !== undefined)
                out.push(`(change to T${t.number} ${t.name.replace(/[()]/g, "")}, set Z0)`, "M0");
            tool = t;
        }
        if (!knife) seconds += spindleOn(out, m, c.rpm);
        let mode = "";
        let feed = -1;
        // runs of cuts that lie on a circle written as one G2/G3 (setting «Дуги G2/G3»)
        const arcs = !knife && m.arcs !== false;
        // A as the operation gives it, to A on the machine: whole turns added so a rapid turns
        // the short way (never back through a full turn), cuts on from there continuously
        let turns = rot ? nearestTurn(list[0]?.a ?? 0, pos.a) - (list[0]?.a ?? 0) : 0;
        const leaveInverse = () => {
            if (!inverse) return;
            out.push("G94");
            inverse = false;
            feed = -1;
        };
        for (let li = 0; li < list.length; li++) {
            const mv = list[li];
            let ma = pos.a;
            if (rot) {
                const given = mv.a ?? 0;
                if (mv.type === "rapid") turns = nearestTurn(given, pos.a) - given;
                ma = given + turns;
            }
            if (rot && f(ma) !== f(pos.a)) {
                if (mv.type === "rapid") {
                    // turned only clear of the stock, and on its own: then across
                    if (pos.z < safeTop - 1e-6) {
                        out.push(`G0 Z${f(safeTop)}`);
                        seconds += ((safeTop - pos.z) / m.rapidFeed) * 60;
                        pos = { ...pos, z: safeTop };
                    }
                    out.push(`G0 A${f(rot.reverse ? -ma : ma)}`);
                    mode = "G0";
                    seconds += (Math.abs(ma - pos.a) / m.rapidFeed) * 60;
                    pos = { ...pos, a: ma };
                } else {
                    seconds += turningCut(out, mv, ma, pos, rot, mode, inverse, cutData(op, t));
                    if (rot.feedMode !== "g94") inverse = true;
                    mode = "G1";
                    feed = -1;
                    pos = { x: mv.x, y: mv.y, z: mv.z, a: ma };
                    b.minX = Math.min(b.minX, mv.x);
                    b.minY = Math.min(b.minY, mv.y);
                    b.maxX = Math.max(b.maxX, mv.x);
                    b.maxY = Math.max(b.maxY, mv.y);
                    b.minZ = Math.min(b.minZ, mv.z);
                    continue;
                }
            }
            if (mv.type !== "rapid") leaveInverse();
            if (arcs && mv.type === "feed") {
                let end = li;
                // a run of cuts at one feed (and one A: an arc is in the XY plane)
                while (
                    end + 1 < list.length &&
                    list[end + 1].type === "feed" &&
                    (list[end + 1].feedScale ?? 1) === (mv.feedScale ?? 1) &&
                    (list[end + 1].a ?? 0) === (mv.a ?? 0)
                )
                    end++;
                if (end - li >= 3) {
                    const run = list.slice(li, end + 1);
                    const pieces = fitArcs(pos, run);
                    const runFeed = c.feed * (mv.feedScale ?? 1);
                    if (pieces.some((q) => q.kind === "arc")) {
                        const start0 = pos;
                        for (const q of pieces) {
                            const to = { ...q.to, a: pos.a };
                            // compared as written: a difference under the last digit is no move
                            const dx = f(to.x) !== f(pos.x);
                            const dy = f(to.y) !== f(pos.y);
                            const dz = f(to.z) !== f(pos.z);
                            // an arc that ends where it starts as written is a full circle to the
                            // controller — a short one written as the line it is
                            const arc = q.kind === "arc" && (dx || dy);
                            if (!arc && !dx && !dy && !dz) {
                                pos = to;
                                continue;
                            }
                            const g = !arc ? "G1" : q.kind === "arc" && q.clockwise ? "G2" : "G3";
                            const words = [g === mode ? "" : g];
                            if (dx || arc) words.push(`X${f(to.x)}`);
                            if (dy || arc) words.push(`Y${f(to.y)}`);
                            if (dz) words.push(`Z${f(to.z)}`);
                            if (arc && q.kind === "arc")
                                words.push(`I${f(q.cx - pos.x)}`, `J${f(q.cy - pos.y)}`);
                            if (runFeed !== feed) {
                                words.push(`F${Math.round(runFeed)}`);
                                feed = runFeed;
                            }
                            out.push(words.filter((w) => w !== "").join(" "));
                            mode = g;
                            pos = to;
                        }
                        for (const r of run) {
                            b.minX = Math.min(b.minX, r.x);
                            b.minY = Math.min(b.minY, r.y);
                            b.maxX = Math.max(b.maxX, r.x);
                            b.maxY = Math.max(b.maxY, r.y);
                            b.minZ = Math.min(b.minZ, r.z);
                        }
                        // the time as the straight pieces' (the arcs follow them within 0.005 mm)
                        let prev: { x: number; y: number; z: number } = start0;
                        for (const r of run) {
                            seconds += (Math.hypot(r.x - prev.x, r.y - prev.y, r.z - prev.z) / runFeed) * 60;
                            prev = r;
                        }
                        li = end;
                        continue;
                    }
                }
            }
            const g = mv.type === "rapid" ? "G0" : "G1";
            const want =
                mv.type === "rapid"
                    ? m.rapidFeed
                    : mv.type === "plunge"
                      ? c.plunge
                      : c.feed * (mv.feedScale ?? 1);
            const words = [g === mode ? "" : g];
            // compared as written: a difference under the last digit is no move
            if (f(mv.x) !== f(pos.x)) words.push(`X${f(mv.x)}`);
            if (f(mv.y) !== f(pos.y)) words.push(`Y${f(mv.y)}`);
            if (f(mv.z) !== f(pos.z)) words.push(`Z${f(mv.z)}`);
            if (g === "G1" && want !== feed) {
                words.push(`F${Math.round(want)}`);
                feed = want;
            }
            const line = words.filter((w) => w !== "").join(" ");
            // the mode only as written: a line left out sets nothing on the controller
            if (line !== "" && line !== g) {
                out.push(line);
                mode = g;
            }
            const d = Math.hypot(mv.x - pos.x, mv.y - pos.y, mv.z - pos.z);
            seconds += (d / want) * 60;
            pos = { x: mv.x, y: mv.y, z: mv.z, a: pos.a };
            if (mv.type !== "rapid") {
                b.minX = Math.min(b.minX, mv.x);
                b.minY = Math.min(b.minY, mv.y);
                b.maxX = Math.max(b.maxX, mv.x);
                b.maxY = Math.max(b.maxY, mv.y);
                b.minZ = Math.min(b.minZ, mv.z);
            }
        }
        if (!knife && (m.coolant || m.air !== "off")) out.push("M9");
        moves.push({ op, tool: t, moves: list });
    }
    if (inverse) out.push("G94");
    out.push("", "M5", `G0 Z${f(safeTop)}`, ...post.end, "");
    // the hard rule, whatever was built above: a knife's program has no word that turns a spindle
    const lines = knife ? withoutSpindle(out) : out;
    return { gcode: lines.join("\n"), moves, seconds, skipped, bounds: b, knife, madeSafe };
}

/**
 * A cut that turns A (wrapping, a helix): one G1 with the axes and A. The feed is the cutter's
 * speed over the work — the length the move really is there, the turn taken at the radius the
 * tip is at from the axis. G93 (inverse time, the default): F = 1 / the minutes the move takes,
 * on every such line (the controller asks for it). G94: the controller takes the move's length as
 * if a degree were a millimetre, √(dX² + dY² + dZ² + dA²), so F is scaled by that over the true
 * length. The seconds it takes.
 */
function turningCut(
    out: string[],
    mv: MillMove,
    ma: number,
    pos: { x: number; y: number; z: number; a: number },
    rot: RotarySettings,
    mode: string,
    inverse: boolean,
    c: { feed: number; plunge: number },
): number {
    const dx = mv.x - pos.x;
    const dy = mv.y - pos.y;
    const dz = mv.z - pos.z;
    const da = ma - pos.a;
    const r = (radiusOf(pos, rot.axis) + radiusOf(mv, rot.axis)) / 2;
    const length = Math.max(1e-6, Math.hypot(dx, dy, dz, (r * da * Math.PI) / 180));
    const want = mv.type === "plunge" ? c.plunge : c.feed * (mv.feedScale ?? 1);
    const words = [mode === "G1" ? "" : "G1"];
    if (f(mv.x) !== f(pos.x)) words.push(`X${f(mv.x)}`);
    if (f(mv.y) !== f(pos.y)) words.push(`Y${f(mv.y)}`);
    if (f(mv.z) !== f(pos.z)) words.push(`Z${f(mv.z)}`);
    words.push(`A${f(rot.reverse ? -ma : ma)}`);
    if (rot.feedMode === "g94") {
        const said = Math.hypot(dx, dy, dz, da);
        words.push(`F${f(Math.round(((want * said) / length) * 10) / 10)}`);
    } else {
        if (!inverse) out.push("G93");
        words.push(`F${fInverse(want / length)}`);
    }
    out.push(words.filter((w) => w !== "").join(" "));
    return (length / want) * 60;
}

/** The spindle started (and the air / coolant), with its spin-up wait: the seconds that takes. */
function spindleOn(out: string[], m: MillMachine, rpm: number): number {
    out.push(`S${Math.round(rpm)} M3`);
    if (m.spindleDelay > 0) out.push(`G4 P${f(m.spindleDelay)}`);
    if (m.coolant || m.air === "m8") out.push("M8");
    else if (m.air === "m7") out.push("M7");
    return m.spindleDelay;
}
