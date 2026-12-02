// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { fitArcs } from "./arcFit";
import { withoutSpindle } from "./camRun";
import { type CamTool, isKnife } from "./camTools";
import { knifeCanDo } from "./dragKnife";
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

export type SkipReason = "noTool" | "noGeometry" | "knifeOp" | "knifeJob";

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
): MillProgram {
    const post = POSTS[m.post] ?? POSTS.grbl;
    const knife = isKnifeJob(ops, tools);
    const out: string[] = [
        ...post.begin,
        `(Kern3D milling, ${m.post})`,
        ...(knife ? ["(drag knife: the spindle stays off)"] : []),
        "G21 G90 G17 G94",
        ...(knife ? ["M5"] : []),
        `G0 Z${f(m.heights.safeZ)}`,
    ];
    const moves: MillProgram["moves"] = [];
    const skipped: MillProgram["skipped"] = [];
    let seconds = 0;
    let tool: CamTool | undefined;
    let pos = { x: 0, y: 0, z: m.heights.safeZ };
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
    const map = !knife && box ? new StockMap(box) : undefined;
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
        let list = operationMoves(op, t, m.heights, surface, map);
        // every operation ends up at the safe height (a pocket's last ring may leave the cutter
        // down, staying for a next ring that did not come)
        const end = list.at(-1);
        if (end && end.z < m.heights.safeZ - 1e-9)
            list.push({ type: "rapid", x: end.x, y: end.y, z: m.heights.safeZ });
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
            if (tool !== undefined) out.push("M5", `G0 Z${f(m.heights.safeZ)}`);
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
        for (let li = 0; li < list.length; li++) {
            const mv = list[li];
            if (arcs && mv.type === "feed") {
                let end = li;
                // a run of cuts at one feed
                while (
                    end + 1 < list.length &&
                    list[end + 1].type === "feed" &&
                    (list[end + 1].feedScale ?? 1) === (mv.feedScale ?? 1)
                )
                    end++;
                if (end - li >= 3) {
                    const run = list.slice(li, end + 1);
                    const pieces = fitArcs(pos, run);
                    const runFeed = c.feed * (mv.feedScale ?? 1);
                    if (pieces.some((q) => q.kind === "arc")) {
                        const start0 = pos;
                        for (const q of pieces) {
                            const to = q.to;
                            // compared as written: a difference under the last digit is no move
                            const dx = f(to.x) !== f(pos.x);
                            const dy = f(to.y) !== f(pos.y);
                            const dz = f(to.z) !== f(pos.z);
                            // an arc that ends where it starts as written is a full circle to the
                            // controller — a short one written as the line it is
                            const arc = q.kind === "arc" && (dx || dy);
                            if (!arc && !dx && !dy && !dz) {
                                pos = { x: to.x, y: to.y, z: to.z };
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
                            pos = { x: to.x, y: to.y, z: to.z };
                        }
                        for (const r of run) {
                            b.minX = Math.min(b.minX, r.x);
                            b.minY = Math.min(b.minY, r.y);
                            b.maxX = Math.max(b.maxX, r.x);
                            b.maxY = Math.max(b.maxY, r.y);
                            b.minZ = Math.min(b.minZ, r.z);
                        }
                        // the time as the straight pieces' (the arcs follow them within 0.005 mm)
                        let prev = start0;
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
            pos = { x: mv.x, y: mv.y, z: mv.z };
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
    out.push("", "M5", `G0 Z${f(m.heights.safeZ)}`, ...post.end, "");
    // the hard rule, whatever was built above: a knife's program has no word that turns a spindle
    const lines = knife ? withoutSpindle(out) : out;
    return { gcode: lines.join("\n"), moves, seconds, skipped, bounds: b, knife, madeSafe };
}

/** The spindle started (and the air / coolant), with its spin-up wait: the seconds that takes. */
function spindleOn(out: string[], m: MillMachine, rpm: number): number {
    out.push(`S${Math.round(rpm)} M3`);
    if (m.spindleDelay > 0) out.push(`G4 P${f(m.spindleDelay)}`);
    if (m.coolant || m.air === "m8") out.push("M8");
    else if (m.air === "m7") out.push("M7");
    return m.spindleDelay;
}
