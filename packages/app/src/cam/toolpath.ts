// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { type AdaptivePlan, adaptivePlan } from "./adaptive";
import { type CamTool, isKnife, knifeOf } from "./camTools";
import { knifeCanDo, knifeLineMoves, knifeRingMoves } from "./dragKnife";
import {
    intersectRegions,
    offsetRegion,
    oriented,
    type Pt,
    region,
    ringArea,
    ringLength,
    thinned,
} from "./offset";
import type { StockMap } from "./stockMap";
import {
    finish3d,
    type HeightField,
    linkHeights,
    rough3d,
    roughFloorOf,
    roughLevels,
    tipHeights,
} from "./surface3d";

/**
 * 2.5D milling operations: a profile (a part cut out, on, outside or inside its outline), a
 * pocket (the inside cleared), an engraving (the tool along the lines) and drilling. The work's
 * top is Z 0, depths go down (negative Z), the stock's X Y as drawn.
 */
export const OPERATION_KINDS = [
    "profile",
    "pocket",
    "engrave",
    "drill",
    "facing",
    "helix",
    "thread",
    "chamfer",
    "vcarve",
    "rough3d",
    "finish3d",
] as const;
/**
 * Continuous 4th-axis operations (`rotary.ts`): an outline wrapped round the stock, a helical
 * groove / thread on a shaft. Offered apart from the 3-axis kinds, in a job with the A axis on.
 */
export const ROTARY_OPERATION_KINDS = ["wrap4", "helix4"] as const;
export type OperationKind = (typeof OPERATION_KINDS)[number] | (typeof ROTARY_OPERATION_KINDS)[number];
export const PROFILE_SIDES = ["outside", "inside", "on"] as const;
export type ProfileSide = (typeof PROFILE_SIDES)[number];

export interface Tabs {
    /** Bridges left on a profile so the part does not come loose; 0 — none. */
    count: number;
    /** Length along the outline and height above the bottom, mm. */
    width: number;
    height: number;
}

export interface CamOperation {
    id: string;
    name: string;
    kind: OperationKind;
    toolId: string;
    /** Total depth below the top, mm (positive). */
    depth: number;
    /** Overrides of the tool's cutting data; undefined — the tool's. */
    stepDown?: number;
    stepOver?: number;
    feed?: number;
    plunge?: number;
    rpm?: number;
    side: ProfileSide;
    /** Climb (the cutter's teeth meet the work as it moves forward) rather than conventional. */
    climb: boolean;
    /** Enter by ramping down along the path instead of plunging straight. */
    ramp: boolean;
    /** Left on the walls for a finishing pass, mm. */
    allowance: number;
    tabs: Tabs;
    /** Drilling: the depth of a peck before a retract to clear the chips; 0 — in one go. */
    peck: number;
    /** The outlines (closed rings) or lines; drilling: the hole centres. */
    rings: Pt[][];
    points: Pt[];
    hidden?: boolean;
    /** Helix bore / thread milling: the hole's diameter, mm. */
    holeDiameter?: number;
    /** Thread milling: the pitch, mm (right hand: climbing up anticlockwise). */
    pitch?: number;
    /** Chamfer: the width of the bevel on the edge, mm. */
    chamferWidth?: number;
    /** Leads: the tool comes onto and leaves a profile along a quarter arc of this radius, mm. */
    lead?: number;
    /** Pocket: «dogbone» notches in inside corners so a square part fits (CNC joinery). */
    dogbones?: boolean;
    /**
     * Pocket roughing: adaptive clearing (`adaptive.ts`) instead of rings — a helix in, then
     * arcs that never take more than the step-over across (no full-width cut in a corner, no
     * slot); an area it cannot plan (too narrow) is still cut ring by ring.
     */
    adaptive?: boolean;
    /** The shape (job.shapes) the geometry came from. */
    shapeId?: string;
    /**
     * Finishing on a profile / pocket: after the roughing (which leaves `allowance` on the walls
     * and `floorAllowance` on the floor) this many light passes on the wall at full depth, the
     * allowance shared between them; 0 — none (the allowance left for another operation).
     */
    finishPasses?: number;
    /** Left on the floor by the roughing, mm: a pocket's floor is then cleared at full depth. */
    floorAllowance?: number;
    /** Finishing: the last wall pass once more with no material left (a spring pass). */
    springPass?: boolean;
    /**
     * Profile / pocket: the depth the material starts at, mm (positive) — a level under one
     * already cleared starts there, not at the top; undefined or 0 — the top.
     */
    startDepth?: number;
    /**
     * Profile / pocket: only the finishing (the floor and the wall passes) — the roughing was an
     * operation of its own, done earlier with the allowances left.
     */
    finishOnly?: boolean;
    /**
     * Finishing only: the floor this level really has (its area without the deeper pockets
     * inside it, already cut lower) — the floor pass covers just that, a cutter's reach round it,
     * not the air over the deeper pockets.
     */
    floorRings?: Pt[][];
    /**
     * Engraving a broken edge of a model (from «Распознать деталь»): the angled cutter follows the
     * part's height field — down to `depth`, never into the part; `startDepth` is the edge's level.
     */
    onSurface?: boolean;
    /**
     * 3D roughing as step-down finishing («ступенчатая»): the levels this cusp apart (mm), each
     * cutting only the band the roughing left (`band` mm, its step plus allowance).
     */
    cusp?: number;
    band?: number;
    /** The 3D roughing before it (its flat cutter, allowance, step down): the stock it left. */
    roughBefore?: { diameter: number; allowance: number; stepDown: number };
    /** 3D finishing: the rows run along Y (else along X). */
    alongY?: boolean;
    /**
     * Indexed 4th axis (3+1): the A angles, degrees, this operation is cut at — once per side,
     * the part turned there; undefined / empty — A 0 alone (in a job with the A axis on).
     */
    indexAngles?: number[];
    /** Wrapping / helical groove: the diameter of the surface cut into, mm (undefined — the stock's). */
    wrapDiameter?: number;
    /** Helical groove: where it starts and ends along the rotary axis, mm (X or Y). */
    rotaryStart?: number;
    rotaryEnd?: number;
    /** Helical groove: how many starts (helices evenly round); undefined — 1. */
    starts?: number;
    /** Helical groove: a left-hand helix (else right hand). */
    leftHand?: boolean;
    /** Helical groove: the passes to the full depth (equal chip area); undefined — by the step down. */
    passes?: number;
}

export interface MillMove {
    type: "rapid" | "feed" | "plunge";
    x: number;
    y: number;
    z: number;
    /** A cut at this share of the operation's feed (a full-width slot in a fast roughing). */
    feedScale?: number;
    /**
     * The rotary axis A, degrees (4th-axis jobs only): continuous within an operation — the
     * program turns it the short way only where a rapid sets it (`camGcode.ts`).
     */
    a?: number;
}

export interface Heights {
    /** Above everything: moves between features, mm. */
    safeZ: number;
    /** Just above the work: where a plunge starts at feed, mm. */
    clearance: number;
    /**
     * Between a pocket's rings (and 3D roughing's) the cutter goes on at its depth to the next
     * ring, a step-over away, instead of up to the safe height and down again (undefined — on).
     */
    stayDown?: boolean;
}

/** The ramp's slope, degrees: gentle enough for small cutters. */
const RAMP_DEG = 4;

export interface ResolvedCut {
    stepDown: number;
    stepOver: number;
    feed: number;
    plunge: number;
    rpm: number;
}

export function cutData(op: CamOperation, tool: CamTool): ResolvedCut {
    return {
        stepDown: Math.max(0.01, op.stepDown ?? tool.stepDown),
        stepOver: Math.max(0.01, Math.min(tool.diameter, op.stepOver ?? tool.stepOver)),
        feed: Math.max(1, op.feed ?? tool.feed),
        plunge: Math.max(1, op.plunge ?? tool.plunge),
        rpm: Math.max(0, op.rpm ?? tool.rpm),
    };
}

/** The pass depths from `start` (mm below the top) down to `depth`, evenly (negative Z). */
export function levelsFrom(start: number, depth: number, stepDown: number): number[] {
    const s = Math.max(0, Math.min(start, depth));
    return levels(depth - s, stepDown).map((z) => z - s);
}

/** The pass depths (negative Z) from the first step down to the full depth, evenly. */
export function levels(depth: number, stepDown: number): number[] {
    const d = Math.max(0, depth);
    if (d === 0) return [];
    const n = Math.max(1, Math.ceil(d / Math.max(0.01, stepDown) - 1e-9));
    return Array.from({ length: n }, (_, i) => -(d * (i + 1)) / n);
}

class Path {
    readonly moves: MillMove[] = [];
    constructor(readonly h: Heights) {}
    last(): MillMove | undefined {
        return this.moves.at(-1);
    }
    /** The share of the feed the cuts pushed now take (1 — the operation's feed). */
    feedScale = 1;
    /**
     * Down to just over the level a cut starts at at rapid (the column above it cleared by the
     * levels before): set by operations that start below the top under cleared ground.
     */
    fastDown = false;
    /** Down to `z` from over the work: rapid to just above it when allowed, then at plunge feed. */
    down(x: number, y: number, z: number) {
        const l = this.last();
        if (this.fastDown && l && l.type === "rapid" && z < -this.h.clearance)
            this.push("rapid", x, y, z + this.h.clearance);
        else if (this.linkZ && l && l.type === "rapid") {
            // the operation knows the stock left: at rapid down to just over it under the cutter
            // here (a hop may have crossed far higher ground) — not all the way at plunge feed
            const p = { x, y };
            const over = this.linkZ(p, p);
            if (over < l.z - 1e-6 && over > z + 1e-6) this.push("rapid", x, y, over);
        }
        this.push("plunge", x, y, z);
    }
    push(type: MillMove["type"], x: number, y: number, z: number) {
        const l = this.last();
        if (
            l !== undefined &&
            Math.abs(l.x - x) < 1e-6 &&
            Math.abs(l.y - y) < 1e-6 &&
            Math.abs(l.z - z) < 1e-6
        )
            return;
        if (type === "feed" && this.feedScale !== 1)
            this.moves.push({ type, x, y, z, feedScale: this.feedScale });
        else this.moves.push({ type, x, y, z });
    }
    /**
     * The height a move from `a` to `b` may cross at (clear of the part and the stock left under
     * the whole cutter, with a margin), when the operation knows it; else the safe height.
     */
    linkZ?: (a: Pt, b: Pt) => number;
    /** Up to safe height, across, down to just above the work. */
    approach(p: Pt) {
        const l = this.last();
        if (l !== undefined && this.linkZ) {
            // only as high as the way across needs (a short hop, not up to the safe height)
            const z = Math.min(this.h.safeZ, Math.max(l.z, this.linkZ(l, p)));
            this.push("rapid", l.x, l.y, z);
            this.push("rapid", p.x, p.y, z);
            return;
        }
        if (l !== undefined) this.push("rapid", l.x, l.y, this.h.safeZ);
        this.push("rapid", p.x, p.y, this.h.safeZ);
        this.push("rapid", p.x, p.y, this.h.clearance);
    }
    retract() {
        const l = this.last();
        if (l !== undefined) this.push("rapid", l.x, l.y, this.h.safeZ);
    }
}

/** Where along a closed ring distance `s` falls (wrapping round). */
function pointAt(ring: Pt[], cumulative: number[], total: number, s: number): Pt {
    let d = ((s % total) + total) % total;
    let i = 0;
    while (i < ring.length - 1 && cumulative[i + 1] < d) i++;
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    const len = cumulative[i + 1] - cumulative[i];
    d -= cumulative[i];
    const t = len > 0 ? Math.min(1, d / len) : 0;
    return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

/**
 * One closed ring cut level by level: each level entered by a ramp along the ring (or a
 * plunge), then once round — the ramp's stretch cut again at full depth — and over the tabs
 * at their height.
 */
function cutRing(
    path: Path,
    ring: Pt[],
    zs: number[],
    opts: {
        ramp: boolean;
        from?: number;
        tabs?: { centres: number[]; half: number; top: number };
        /** Go on from where the cutter is, at its depth, if the ring is this near (mm). */
        stay?: number;
    },
) {
    // staying down: the ring started where it is nearest the cutter, reached at feed
    const here = path.last();
    const stay =
        opts.stay !== undefined &&
        path.h.stayDown !== false &&
        here !== undefined &&
        here.type !== "rapid" &&
        zs.length === 1 &&
        Math.abs(here.z - zs[0]) < 1e-6;
    if (stay) {
        let best = 0;
        let bd = Infinity;
        ring.forEach((q, i) => {
            const d = Math.hypot(q.x - here.x, q.y - here.y);
            if (d < bd) {
                bd = d;
                best = i;
            }
        });
        if (bd <= opts.stay!) {
            ring = [...ring.slice(best), ...ring.slice(0, best)];
            path.push("feed", ring[0].x, ring[0].y, zs[0]);
            cutRingAt(path, ring, zs, { ...opts, from: zs[0] }, false);
            return;
        }
    }
    cutRingAt(path, ring, zs, opts, true);
}

function cutRingAt(
    path: Path,
    ring: Pt[],
    zs: number[],
    opts: {
        ramp: boolean;
        from?: number;
        tabs?: { centres: number[]; half: number; top: number };
        stay?: number;
    },
    enter: boolean,
) {
    const cumulative = [0];
    for (let i = 0; i < ring.length; i++) {
        const a = ring[i];
        const b = ring[(i + 1) % ring.length];
        cumulative.push(cumulative[i] + Math.hypot(b.x - a.x, b.y - a.y));
    }
    const total = cumulative[ring.length];
    if (total <= 1e-6) return;
    const start = ring[0];
    if (enter) path.approach(start);
    let z = opts.from ?? 0;
    // down at plunge feed to the top (or the last level cut), then ramp from there
    if (enter) path.down(start.x, start.y, z);
    const inTab = (s: number) => {
        const t = opts.tabs;
        if (t === undefined) return false;
        const m = ((s % total) + total) % total;
        return t.centres.some(
            (c) =>
                Math.abs(m - c) <= t.half ||
                Math.abs(m - c - total) <= t.half ||
                Math.abs(m - c + total) <= t.half,
        );
    };
    // each level starts where the last one ended: no move back along the cut ring
    let s0 = 0;
    const local = (g: number) => (((g - s0) % total) + total) % total;
    for (const level of zs) {
        const rampLength = opts.ramp
            ? Math.min(total, (z - level) / Math.tan((RAMP_DEG * Math.PI) / 180))
            : 0;
        if (rampLength <= 1e-6) {
            const here = pointAt(ring, cumulative, total, s0);
            path.push("plunge", here.x, here.y, level);
        }
        // breakpoints (from this level's start): the ring's corners, the ramp's end, the tabs' edges
        const marks = new Set<number>([rampLength]);
        const edges = [...cumulative];
        if (opts.tabs !== undefined)
            for (const c of opts.tabs.centres) edges.push(c - opts.tabs.half, c + opts.tabs.half);
        for (const g of edges) for (const k of [0, 1]) marks.add(local(g) + k * total);
        const end = total + rampLength;
        const stops = [...marks].filter((x) => x > 1e-9 && x < end - 1e-9).sort((a, b) => a - b);
        stops.push(end);
        const depthAt = (x: number) => {
            const base = x < rampLength ? z + ((level - z) * x) / rampLength : level;
            return opts.tabs !== undefined && base < opts.tabs.top && inTab(x + s0) ? opts.tabs.top : base;
        };
        let prev = 0;
        let zNow = rampLength > 1e-6 ? z : level;
        for (const x of stops) {
            const len = x - prev;
            const zFrom = depthAt(prev + len * 1e-4);
            // a tab's edge: straight up or down where it starts
            if (Math.abs(zFrom - zNow) > 1e-6) {
                const q = pointAt(ring, cumulative, total, prev + s0);
                path.push("feed", q.x, q.y, zFrom);
            }
            const p = pointAt(ring, cumulative, total, x + s0);
            zNow =
                x <= rampLength + 1e-9
                    ? depthAt(Math.min(x, rampLength) - 1e-9 * 0)
                    : depthAt(x - len * 1e-4);
            if (x <= rampLength + 1e-9)
                zNow = x >= rampLength - 1e-9 ? level : z + ((level - z) * x) / rampLength;
            if (opts.tabs !== undefined && zNow < opts.tabs.top && inTab(x - len * 1e-4 + s0))
                zNow = opts.tabs.top;
            path.push("feed", p.x, p.y, zNow);
            prev = x;
        }
        s0 = (s0 + end) % total;
        z = level;
    }
    // left at depth when the next ring may follow there (the next approach lifts if not)
    if (opts.stay === undefined || path.h.stayDown === false) path.retract();
}

/** An open line followed level by level, there and back (no lift between levels). */
function cutLine(path: Path, line: Pt[], zs: number[], from?: number) {
    if (line.length < 2) return;
    path.approach(line[0]);
    // cleared ground above (a level's corners): fast down to it first
    if (from !== undefined && from < 0) path.down(line[0].x, line[0].y, from);
    let forward = true;
    for (const level of zs) {
        const pts = forward ? line : [...line].reverse();
        path.push("plunge", pts[0].x, pts[0].y, level);
        for (const p of pts.slice(1)) path.push("feed", p.x, p.y, level);
        forward = !forward;
    }
    path.retract();
}

function closedRings(rings: readonly Pt[][]): Pt[][] {
    return rings.filter((r) => r.length >= 3);
}

/**
 * The tool's moves for one operation. Climb milling on an outline outside means going round
 * clockwise (the cutter turning clockwise from above), counter-clockwise inside and in pockets.
 */
export function operationMoves(
    op: CamOperation,
    tool: CamTool,
    h: Heights,
    /** The part's surface (3D roughing / finishing): from the body the job was read from. */
    surface?: HeightField,
    /**
     * The stock as the program has left it before this operation (`millProgram` keeps it): where
     * the operation would start below it (a level «already cleared» that was not, a place its
     * roughing could not get into) it starts from the stock instead, in its steps.
     */
    stock?: StockMap,
): MillMove[] {
    if (isKnife(tool)) return knifeMoves(op, tool, h);
    // the 4th axis' continuous operations are made in `rotary.ts`
    if ((ROTARY_OPERATION_KINDS as readonly string[]).includes(op.kind)) return [];
    const c = cutData(op, tool);
    // the highest stock under the cutter anywhere over an area of its centres / along a ring (a
    // hair inside its edge: a wall's allowance beside it is no stock in the way)
    const reach = Math.max((tool.diameter / 2) * 0.5, tool.diameter / 2 - 0.3);
    const stockOver = (area: Pt[][]) =>
        stock && area.length > 0 ? stock.highestIn(offsetRegion(area, reach)) : -Infinity;
    const stockAlong = (ring: Pt[], within = reach) =>
        stock ? stock.highestAlong(ring, within, true) : -Infinity;
    // where the material starts: a profile / pocket under a level already cleared
    const start =
        op.kind === "profile" || op.kind === "pocket" || (op.kind === "engrave" && !op.onSurface)
            ? Math.max(0, Math.min(op.startDepth ?? 0, op.depth))
            : 0;
    const zs = levelsFrom(start, op.depth, c.stepDown);
    const path = new Path(h);
    // under ground already cleared (a level below the top, a 3D roughing pass from the one above):
    // down to it at rapid — not the step-down finishing, whose band may have a step left over it
    path.fastDown =
        op.kind === "pocket" ||
        op.kind === "profile" ||
        (op.kind === "engrave" && !op.onSurface) ||
        (op.kind === "rough3d" && (op.cusp === undefined || op.roughBefore !== undefined));
    const radius = tool.diameter / 2;
    if (op.kind === "drill") {
        const peck = op.peck > 0 ? op.peck : op.depth;
        for (const p of op.points) {
            path.approach(p);
            let z = 0;
            while (z > -op.depth + 1e-9) {
                z = Math.max(-op.depth, z - peck);
                path.push("plunge", p.x, p.y, z);
                if (z > -op.depth + 1e-9) path.push("rapid", p.x, p.y, h.clearance);
                if (z > -op.depth + 1e-9) path.push("rapid", p.x, p.y, Math.min(h.clearance, z + 0.3));
            }
            path.retract();
        }
        return path.moves;
    }
    if (op.kind === "facing") return facingMoves(op, tool, h, zs, c.stepOver);
    if (op.kind === "rough3d" || op.kind === "finish3d") {
        if (!surface) return [];
        const tips = tipHeights(surface, tool, Math.max(0, op.allowance));
        if (op.kind === "finish3d")
            return finish3d(
                surface,
                tips,
                tool,
                {
                    stepOver: c.stepOver,
                    stepDown: c.stepOver,
                    maxDepth: op.depth,
                    alongY: op.alongY === true,
                },
                h.safeZ,
                op.rings.length > 0 ? op.rings : undefined,
            );
        const st = {
            minX: surface.minX + 10,
            minY: surface.minY + 10,
            width: (surface.cols - 1) * surface.cell - 20,
            height: (surface.rows - 1) * surface.cell - 20,
        };
        // the step-down finishing: the stock its roughing left (its cutter, allowance, levels)
        let roughFloor: Float32Array | undefined;
        if (op.cusp !== undefined && op.roughBefore) {
            const rt: CamTool = {
                ...tool,
                kind: "flat",
                diameter: op.roughBefore.diameter,
                cornerRadius: 0,
                angle: 0,
            };
            const rTips = tipHeights(surface, rt, op.roughBefore.allowance);
            roughFloor = roughFloorOf(
                surface,
                rTips,
                roughLevels(
                    surface,
                    rTips,
                    op.roughBefore.stepDown,
                    op.depth,
                    op.rings.length > 0 ? op.rings : undefined,
                ),
            );
            // hops between its bands only as high as the stock left and the part need under the
            // cutter (outside its area the stock's top), a millimetre over
            path.linkZ = linkHeights(
                surface,
                tips,
                roughFloor,
                tool,
                op.rings.length > 0 ? op.rings : undefined,
                h.clearance,
            );
        }
        const levelsCut = rough3d(
            surface,
            tips,
            tool,
            {
                stepDown: c.stepDown,
                stepOver: c.stepOver,
                maxDepth: op.depth,
                climb: op.climb,
                terrace:
                    op.cusp !== undefined ? { cusp: op.cusp, band: op.band ?? 2.5, roughFloor } : undefined,
            },
            st,
            op.rings.length > 0 ? op.rings : undefined,
        );
        // cavity by cavity: each pass from the level above it in the same area — and where the
        // stock is really higher than that (the level above did not get there; a band of the
        // step-down finishing over more than its band), the levels between taken first: the
        // stock followed as this operation cuts it
        const own = stock?.copy();
        const terraced = op.cusp !== undefined;
        const bandOf = op.band ?? 2.5;
        for (const pass of levelsCut) {
            const done = path.moves.length;
            const top = own?.highestIn(offsetRegion(pass.rounds.at(-1) ?? [], reach));
            const meant = terraced ? pass.z + bandOf : pass.from;
            let from = pass.from;
            if (top !== undefined && top > meant + 0.05) {
                from = Math.max(from, top);
                for (const z of levelsFrom(-top, -pass.z, terraced ? bandOf : c.stepDown).slice(0, -1)) {
                    for (const r of pass.rounds.flat())
                        cutRing(path, r, [z], { ramp: op.ramp, from, stay: c.stepOver * 1.5 });
                    from = z;
                }
            }
            for (const r of pass.rounds.flat())
                cutRing(path, r, [pass.z], { ramp: op.ramp, from, stay: c.stepOver * 1.5 });
            own?.cutMoves(path.moves, done, tool);
        }
        return path.moves;
    }
    if (op.kind === "helix" || op.kind === "thread") return helixMoves(op, tool, h, c.stepDown);
    if (op.kind === "chamfer") return chamferMoves(op, tool, h);
    if (op.kind === "vcarve") return vcarveMoves(op, tool, h);
    if (op.kind === "engrave" && op.onSurface) {
        // without the part's surface it cannot know where the part is: nothing rather than a guess
        if (!surface) return [];
        // a broken edge along the part: the angled cutter down to the depth asked, but never
        // below where its shape meets the part (a wall beside, a level above) — the tip follows
        // the part's height field; where it cannot reach the edge's level it lifts over
        const tips = tipHeights(surface, tool, 0);
        const level = -(op.startDepth ?? 0);
        // one pass at the depth asked (an edge), or level by level down to it (a corner)
        const steps =
            c.stepDown < op.depth - (op.startDepth ?? 0) - 1e-6
                ? levelsFrom(op.startDepth ?? 0, op.depth, c.stepDown)
                : [-op.depth];
        const tipAt = (x: number, y: number) => {
            const cc = Math.max(0, Math.min(surface.cols - 1, Math.round((x - surface.minX) / surface.cell)));
            const rr = Math.max(0, Math.min(surface.rows - 1, Math.round((y - surface.minY) / surface.cell)));
            return tips[rr * surface.cols + cc];
        };
        path.fastDown = steps.length > 1;
        steps.forEach((target, si) => {
            // what this level cuts: below the one before (the first: below the cleared level)
            const above = si === 0 ? level : steps[si - 1];
            for (const line of op.rings) {
                const pts: { x: number; y: number; z: number }[] = [];
                for (let i = 1; i < line.length; i++) {
                    const a = line[i - 1];
                    const b = line[i];
                    const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / surface.cell));
                    for (let k = i === 1 ? 0 : 1; k <= n; k++) {
                        const x = a.x + ((b.x - a.x) * k) / n;
                        const y = a.y + ((b.y - a.y) * k) / n;
                        pts.push({ x, y, z: Math.max(target, tipAt(x, y)) });
                    }
                }
                // runs where the cutter gets below the level before (it cuts there)
                let run: typeof pts = [];
                const flush = () => {
                    if (run.length >= 2) {
                        path.approach(run[0]);
                        if (steps.length > 1) path.down(run[0].x, run[0].y, above);
                        path.push("plunge", run[0].x, run[0].y, run[0].z);
                        for (const q of run.slice(1)) path.push("feed", q.x, q.y, q.z);
                        path.retract();
                    }
                    run = [];
                };
                for (const q of pts) {
                    if (q.z < above - 0.01) run.push(q);
                    else flush();
                }
                flush();
            }
        });
        return path.moves;
    }
    if (op.kind === "engrave") {
        for (const r of op.rings) {
            if (r.length >= 3 && Math.hypot(r[0].x - r.at(-1)!.x, r[0].y - r.at(-1)!.y) < 1e-6)
                cutRing(path, r.slice(0, -1), zs, { ramp: op.ramp, from: -start });
            else cutLine(path, r, zs, -start);
        }
        return path.moves;
    }
    const base = region(closedRings(op.rings));
    // finishing: the roughing stops the floor allowance short, the walls are finished after
    const finish = finishing(op, tool);
    const rough = finish?.only ? [] : finish ? levelsFrom(start, op.depth - finish.floor, c.stepDown) : zs;
    if (op.kind === "profile") {
        const sideOf = (allowance: number) =>
            op.side === "outside" ? radius + allowance : op.side === "inside" ? -(radius + allowance) : 0;
        const bottom = -op.depth;
        const cutRings = (rings: Pt[][], levelsAt: number[], ramp: boolean) => {
            for (const r of rings) {
                // the tool goes round the outer ring and the holes' rings each its own way
                const outer = (op.side === "inside") !== isHoleOf(r, rings);
                const ccw = op.climb ? !outer : outer;
                const ring = oriented(r, ccw);
                const total = ringLength(ring);
                const tabs =
                    op.kind === "profile" &&
                    op.tabs.count > 0 &&
                    op.tabs.height > 0 &&
                    op.tabs.height < op.depth
                        ? {
                              centres: Array.from(
                                  { length: op.tabs.count },
                                  (_, i) => ((i + 0.5) * total) / op.tabs.count,
                              ),
                              half: (op.tabs.width + tool.diameter) / 2,
                              top: bottom + op.tabs.height,
                          }
                        : undefined;
                cutRing(path, ring, levelsAt, { ramp, tabs, from: -start });
            }
        };
        cutRings(offsetRegion(base, sideOf(op.allowance)), rough, op.ramp);
        // the finishing passes: the allowance taken off in equal parts, at full depth
        if (finish)
            for (const left of finish.allowances)
                cutRings(offsetRegion(base, sideOf(left)), finish.levels, false);
        return path.moves;
    }
    // pocket: rings from the wall inwards, a step-over apart, cut from the middle out at each level
    // — cavity by cavity: each separate area all its levels down before the cutter goes on to the
    // nearest next one (rings taken by turns across cavities hopped between them every ring)
    const centres = offsetRegion(base, -(radius + op.allowance));
    const areas = separateAreas(
        finish?.only && op.floorRings && op.floorRings.length > 0
            ? intersectRegions(centres, offsetRegion(region(closedRings(op.floorRings)), radius * 0.95))
            : centres,
    );
    // with a floor allowance the floor is cleared once more at full depth (still off the walls)
    const clearing = finish && finish.floor > 0 ? [...rough, -op.depth] : rough;
    const first = finish?.only ? -(op.depth - finish.floor) : -start;
    let at: Pt = path.last() ?? { x: 0, y: 0 };
    const left = [...areas];
    while (left.length > 0) {
        // the nearest area next
        let bi = 0;
        let bd = Infinity;
        left.forEach((a, i) => {
            for (const q of a[0]) {
                const d = Math.hypot(q.x - at.x, q.y - at.y);
                if (d < bd) {
                    bd = d;
                    bi = i;
                }
            }
        });
        const area = left.splice(bi, 1)[0];
        // adaptive clearing: planned once for the area, cut the same at every level
        const plan =
            op.adaptive && !finish?.only
                ? adaptivePlan(area, radius, c.stepOver, { climb: op.climb })
                : undefined;
        const rounds: Pt[][][] = [];
        // each ring shrunk from the area itself (shrinking by a and then b is shrinking by a + b):
        // shrunk from the ring before, it inherits all of that one's vertices and its round joins
        // add more every time, thousands crowded µm apart in the middle
        let current = area;
        while (current.length > 0 && rounds.length < 2000) {
            rounds.push(current);
            current = offsetRegion(area, -c.stepOver * rounds.length).map((r) => thinned(r));
        }
        rounds.reverse();
        // a fast roughing (a pass deeper than the tool's own, a narrow step-over, a raised feed):
        // the first ring in the middle cuts its full width, a slot — it goes down in the tool's
        // own steps at the tool's own feed, the rings after it at the full depth
        const slotFirst = !finish?.only && c.stepDown > tool.stepDown * 1.2 && rounds.length > 1;
        const ordered = (slotFirst ? rounds.slice(1) : rounds).flat();
        // the stock over this area as the program has really left it: higher than the operation
        // was told (a level above cut later by another tool, an open step let out wider than the
        // level above, a place the roughing's cutter could not get into) — its levels from there
        let areaFirst = first;
        let areaClearing = clearing;
        let extra = 0;
        const top = stockOver(area);
        // (a floor allowance of the level above, 0.2 mm, is the first pass's to take)
        if (top > first + 0.3) {
            const floor = finish ? finish.floor : 0;
            const steps = levelsFrom(-top, op.depth - floor, finish?.only ? tool.stepDown : c.stepDown);
            areaFirst = top;
            areaClearing = finish && finish.floor > 0 ? [...steps, -op.depth] : steps;
            // finishing only: those are roughing, at the tool's own feed
            if (finish?.only) extra = steps.length;
        }
        // levels taken from the stock really left: a ring with nothing over its level under the
        // cutter (most of the area was cleared, only a strip of it was not) is not run in the air
        const tops = new Map<Pt[], number>();
        const air = (r: Pt[], level: number) => {
            if (areaFirst === first) return false;
            let t = tops.get(r);
            if (t === undefined) {
                t = stockAlong(r);
                tops.set(r, t);
            }
            return t <= level + 0.05;
        };
        areaClearing.forEach((level, i) => {
            // finishing only: the floor taken from where the roughing stopped
            const from = i === 0 ? areaFirst : areaClearing[i - 1];
            path.feedScale = i < extra ? Math.min(1, tool.feed / Math.max(1, c.feed)) : 1;
            if (plan) {
                adaptiveLevel(path, plan, level, from, op.climb, tool.diameter);
                return;
            }
            if (slotFirst) {
                const steps = levelsFrom(-from, -level, Math.max(0.05, tool.stepDown)).map((z) => z);
                const scale = path.feedScale;
                path.feedScale = Math.min(1, tool.feed / Math.max(1, c.feed));
                for (const r of rounds[0])
                    if (!air(r, level)) cutRing(path, oriented(r, op.climb), steps, { ramp: op.ramp, from });
                path.feedScale = scale;
            }
            for (const r of ordered)
                if (!air(r, level))
                    cutRing(path, oriented(r, op.climb), [level], {
                        ramp: op.ramp,
                        from,
                        stay: c.stepOver * 1.5,
                    });
        });
        path.feedScale = 1;
        at = path.last() ?? at;
    }
    // the highest stock under the middle of the cutter along a ring, where it stands over
    // `over` for at least a cutter's radius (2 mm at least) of the ring's length; −∞ if nowhere
    const standing = (ring: Pt[], over: number) => {
        if (!stock) return -Infinity;
        let high = -Infinity;
        let run = 0;
        for (let i = 0; i < ring.length; i++) {
            const a = ring[i];
            const b = ring[(i + 1) % ring.length];
            const t = stock.highestAlong([a, b], radius * 0.5);
            if (t > over) {
                run += Math.hypot(b.x - a.x, b.y - a.y);
                high = Math.max(high, t);
            }
        }
        return run >= Math.max(2, radius) ? high : -Infinity;
    };
    // then the walls (and the islands' walls): light passes at full depth — a ring that meets
    // stock the roughing left standing (a place narrower than its cutter and allowances) cuts it
    // down first in the tool's own steps at its own feed, not in one pass at full depth
    if (finish)
        for (const left of finish.allowances)
            for (const r of offsetRegion(base, -(radius + left))) {
                const ring = oriented(r, op.climb);
                // (only after a roughing of its own before: the stock known is as it left it)
                // — under the cutter's middle, along a stretch of it: the corners its roughing
                // rounded off by its allowance stand at the edge of the cutter, a crumb in a
                // notch of the outline under a few tenths of it — finishing's to take
                const top = finish.only ? standing(ring, -op.depth + finish.floor + 0.25) : -Infinity;
                if (top > -op.depth + finish.floor + 0.25) {
                    path.feedScale = Math.min(1, tool.feed / Math.max(1, c.feed));
                    cutRing(path, ring, levelsFrom(-top, op.depth, tool.stepDown), {
                        ramp: false,
                        from: top,
                    });
                    path.feedScale = 1;
                } else cutRing(path, ring, finish.levels, { ramp: false, from: -op.depth });
            }
    return path.moves;
}

/** How far off the floor an adaptive plan's long links over cleared ground go at rapid, mm. */
const LINK_LIFT = 0.2;

/**
 * One level of an adaptive plan: down at the helix's start to where the material begins, the
 * helix down to the level (as gentle as a ramp) and once round at it, then the plan's passes —
 * each reached at depth over cleared ground (a long way at rapid, a hair off the floor), by a hop
 * just over the level above (the same plan cleared it) or over the top — at the share of the
 * feed each cut is given.
 */
function adaptiveLevel(
    path: Path,
    plan: AdaptivePlan,
    level: number,
    from: number,
    climb: boolean,
    diameter: number,
) {
    const e = plan.entry;
    const s = { x: e.x + e.r, y: e.y };
    path.approach(s);
    path.down(s.x, s.y, from);
    const turn = 2 * Math.PI * e.r;
    const perTurn = Math.max(0.05, turn * Math.tan((RAMP_DEG * Math.PI) / 180));
    // whole turns: the helix and the round after it end where the first pass starts
    const turns = Math.max(1, Math.ceil((from - level) / perTurn - 1e-9));
    const n = turns * 36;
    // climbing: anticlockwise (the material outside on the cutter's right); then once round flat
    const way = climb ? 1 : -1;
    for (let k = 1; k <= n + 36; k++) {
        const a = (way * 2 * Math.PI * k) / 36;
        const z = k <= n ? from + ((level - from) * k) / n : level;
        path.push("feed", e.x + e.r * Math.cos(a), e.y + e.r * Math.sin(a), z);
    }
    for (const pass of plan.passes) {
        const p0 = pass.pts[0];
        const at = path.last();
        const far = at !== undefined && Math.hypot(p0.x - at.x, p0.y - at.y) > 2 * diameter;
        if (pass.link === "down" && far && at) {
            // a long way back over ground this level has cleared (the plan checked the cutter's
            // whole width along it): at rapid, a hair off the floor
            const z = Math.min(from, level + LINK_LIFT);
            path.push("rapid", at.x, at.y, z);
            path.push("rapid", p0.x, p0.y, z);
            path.push("plunge", p0.x, p0.y, level);
        } else if (pass.link === "down") path.push("feed", p0.x, p0.y, level);
        else {
            if (pass.link === "hop" && at) {
                const z = Math.min(path.h.safeZ, from + path.h.clearance);
                path.push("rapid", at.x, at.y, z);
                path.push("rapid", p0.x, p0.y, z);
            } else path.approach(p0);
            path.down(p0.x, p0.y, level);
        }
        for (let i = 1; i < pass.pts.length; i++) {
            path.feedScale = pass.feed[i - 1];
            path.push("feed", pass.pts[i].x, pass.pts[i].y, level);
        }
        path.feedScale = 1;
    }
    path.retract();
}

/**
 * A drag knife's moves: a profile cuts the outline (outside / inside: moved out / in by the
 * allowance — a blade takes no width), an engraving the lines as drawn; nothing else (the knife
 * cannot clear an area or drill: `knifeCanDo`).
 */
function knifeMoves(op: CamOperation, tool: CamTool, h: Heights): MillMove[] {
    if (!knifeCanDo(op.kind)) return [];
    const k = knifeOf(tool);
    const zs = levels(op.depth, cutData(op, tool).stepDown);
    const moves: MillMove[] = [];
    if (op.kind === "engrave") {
        for (const r of op.rings) {
            const closed = r.length >= 3 && Math.hypot(r[0].x - r.at(-1)!.x, r[0].y - r.at(-1)!.y) < 1e-6;
            moves.push(...(closed ? knifeRingMoves(r, zs, k, h) : knifeLineMoves(r, zs, k, h)));
        }
        return moves;
    }
    const delta = op.side === "outside" ? op.allowance : op.side === "inside" ? -op.allowance : 0;
    const rings = offsetRegion(region(closedRings(op.rings)), delta);
    for (const r of rings) {
        const outer = (op.side === "inside") !== isHoleOf(r, rings);
        moves.push(...knifeRingMoves(oriented(r, op.climb ? !outer : outer), zs, k, h));
    }
    return moves;
}

/**
 * A profile's / pocket's finishing, when it has one: the floor allowance, the allowance left on the
 * wall before each finishing pass (the last 0; the spring pass another 0), and the depths the wall
 * is finished at — full depth at once if the flutes are long enough, else in equal steps.
 */
export function finishing(
    op: CamOperation,
    tool: CamTool,
): { floor: number; allowances: number[]; levels: number[]; only: boolean } | undefined {
    const n = Math.max(0, Math.min(10, Math.round(op.finishPasses ?? 0)));
    if (n === 0 || (op.kind !== "profile" && op.kind !== "pocket") || op.depth <= 0) return undefined;
    const wall = Math.max(0, op.allowance);
    const floor = Math.max(0, Math.min(op.depth * 0.9, op.floorAllowance ?? 0));
    const allowances = Array.from({ length: n }, (_, i) => (wall * (n - 1 - i)) / n);
    if (op.springPass) allowances.push(0);
    const reach = tool.fluteLength > 0 ? tool.fluteLength : op.depth;
    return {
        floor,
        allowances,
        levels: levelsFrom(op.startDepth ?? 0, op.depth, reach),
        only: op.finishOnly === true,
    };
}

/** Whether a ring of an offset result is a hole (inside another ring of it). */
function isHoleOf(ring: Pt[], all: Pt[][]): boolean {
    let area = 0;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++)
        area += (ring[j].x - ring[i].x) * (ring[j].y + ring[i].y);
    // clipper's result: outer rings counter-clockwise, holes clockwise
    return all.length > 0 && area < 0;
}

/** The rings' box. */
function bounds(rings: readonly Pt[][]) {
    const b = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
    for (const r of rings)
        for (const p of r) {
            b.minX = Math.min(b.minX, p.x);
            b.minY = Math.min(b.minY, p.y);
            b.maxX = Math.max(b.maxX, p.x);
            b.maxY = Math.max(b.maxY, p.y);
        }
    return b;
}

/**
 * Facing: the stock's top skimmed flat in rows along X (zigzag, no lifts), the tool running a
 * radius past the edges so no rim is left; rows a step-over apart.
 */
function facingMoves(
    op: CamOperation,
    tool: CamTool,
    h: Heights,
    zs: number[],
    stepOver: number,
): MillMove[] {
    const path = new Path(h);
    const b = bounds(op.rings);
    if (!Number.isFinite(b.minX)) return [];
    const r = tool.diameter / 2;
    const x0 = b.minX - r * 1.1;
    const x1 = b.maxX + r * 1.1;
    const rows: number[] = [];
    for (let y = b.minY + r * 0.5; y < b.maxY - r * 0.5 + stepOver; y += stepOver)
        rows.push(Math.min(y, b.maxY - r * 0.5));
    for (const z of zs) {
        path.approach({ x: x0, y: rows[0] });
        path.push("plunge", x0, rows[0], z);
        rows.forEach((y, i) => {
            const [a, e] = i % 2 === 0 ? [x0, x1] : [x1, x0];
            path.push("feed", a, y, z);
            path.push("feed", e, y, z);
        });
        path.retract();
    }
    return path.moves;
}

/**
 * Helix bore (a hole bigger than the tool, no drill needed) and thread milling: the tool's
 * centre round a circle of (hole − tool)/2 going down by the pitch per turn (bore: by the
 * step-down; ends with a full circle at the bottom). A thread mill goes down to the depth at the
 * centre first and climbs out along the helix — right hand, climb milling, as most do.
 */
function helixMoves(op: CamOperation, tool: CamTool, h: Heights, stepDown: number): MillMove[] {
    const path = new Path(h);
    const hole = op.holeDiameter ?? tool.diameter * 1.5;
    const thread = op.kind === "thread";
    const finishOnly = !thread && op.finishOnly === true;
    // roughing leaves the allowance on the wall; the finishing takes it, round at full depth
    const full = (hole - tool.diameter) / 2;
    const radius = thread || finishOnly ? full : full - Math.max(0, op.allowance);
    if (radius <= 0.01) return [];
    if (finishOnly) {
        const segs = Math.max(48, Math.ceil((2 * Math.PI * radius) / 0.3));
        const reach = tool.fluteLength > 0 ? tool.fluteLength : op.depth;
        const zs = levelsFrom(Math.max(0, Math.min(op.startDepth ?? 0, op.depth)), op.depth, reach);
        for (const c of op.points) {
            const ring: Pt[] = Array.from({ length: segs }, (_, i) => ({
                x: c.x + radius * Math.cos((i / segs) * 2 * Math.PI),
                y: c.y + radius * Math.sin((i / segs) * 2 * Math.PI),
            }));
            // the hole roughed already: down at the wall (the allowance only), round level by level
            cutRing(path, oriented(ring, op.climb), zs, { ramp: false });
        }
        return path.moves;
    }
    const pitch = Math.max(0.05, thread ? (op.pitch ?? 1) : stepDown);
    const segments = Math.max(24, Math.ceil((2 * Math.PI * radius) / 0.3));
    // a bore under a level already cleared starts there, not at the top
    const start = thread ? 0 : Math.max(0, Math.min(op.startDepth ?? 0, op.depth));
    // a hole wider than two cutters: a single helix would leave a core (a slug to fly out) —
    // bored as industrial machines do it: at each level a helix down near the middle, then a
    // spiral out to the wall a step-over a turn, and a full turn round the wall
    if (!thread && hole - 2 * tool.diameter > 0.2) {
        const level = Math.max(0.1, tool.stepDown > 0 ? tool.stepDown : tool.diameter / 2);
        const zs = levelsFrom(start, op.depth, level);
        const r0 = Math.min(radius, tool.diameter * 0.25);
        const stepOver = Math.max(0.05, Math.min(tool.diameter * 0.6, op.stepOver ?? tool.stepOver));
        const seg = (r: number) => Math.max(24, Math.ceil((2 * Math.PI * r) / 0.3));
        for (const c of op.points) {
            const at = (r: number, a: number, z: number): [number, number, number] => [
                c.x + r * Math.cos(a),
                c.y + r * Math.sin(a),
                z,
            ];
            path.approach({ x: c.x + r0, y: c.y });
            let z = -start;
            path.push("plunge", ...at(r0, 0, z));
            for (const lz of zs) {
                // the helix down at r0 (from the level above), a turn per `pitch`
                const n0 = seg(r0);
                const turns = Math.max(1, Math.ceil((z - lz) / pitch));
                for (let i = 1; i <= turns * n0; i++) {
                    const t = i / n0;
                    path.push("feed", ...at(r0, t * 2 * Math.PI, Math.max(lz, z - t * pitch)));
                }
                path.push("feed", ...at(r0, 0, lz));
                // a turn at r0 flat (the helix's floor), then out in a spiral to the wall
                const n = seg(radius);
                for (let i = 1; i <= n0; i++) path.push("feed", ...at(r0, (i / n0) * 2 * Math.PI, lz));
                const spiralTurns = Math.max(0, (radius - r0) / stepOver);
                const steps = Math.ceil(spiralTurns * n);
                for (let i = 1; i <= steps; i++) {
                    const a = (i / n) * 2 * Math.PI;
                    const r = r0 + ((radius - r0) * i) / steps;
                    path.push("feed", ...at(r, a, lz));
                }
                // round the wall once, then back in to r0 over what is cleared
                const a0 = (steps / n) * 2 * Math.PI;
                for (let i = 1; i <= n; i++) path.push("feed", ...at(radius, a0 + (i / n) * 2 * Math.PI, lz));
                path.push("feed", ...at(r0, a0, lz));
                path.push("feed", ...at(r0, 0, lz));
                z = lz;
            }
            path.retract();
        }
        return path.moves;
    }
    const turns = (op.depth - start) / pitch;
    const steps = Math.ceil(turns * segments);
    for (const c of op.points) {
        const at = (a: number, z: number): [number, number, number] => [
            c.x + radius * Math.cos(a),
            c.y + radius * Math.sin(a),
            z,
        ];
        if (thread) {
            path.approach(c);
            path.push("plunge", c.x, c.y, -op.depth);
            path.push("feed", ...at(0, -op.depth));
            for (let i = 1; i <= steps; i++) {
                const t = i / segments;
                path.push("feed", ...at(t * 2 * Math.PI, Math.min(0, -op.depth + t * pitch)));
            }
            const end = path.moves.at(-1)!;
            path.push("feed", c.x, c.y, end.z);
        } else {
            path.approach({ x: at(0, 0)[0], y: at(0, 0)[1] });
            path.push("plunge", ...at(0, -start));
            for (let i = 1; i <= steps; i++) {
                const t = i / segments;
                path.push("feed", ...at(t * 2 * Math.PI, Math.max(-op.depth, -start - t * pitch)));
            }
            // a full turn at the bottom: a flat floor
            for (let i = 1; i <= segments; i++)
                path.push("feed", ...at((steps + i) * ((2 * Math.PI) / segments), -op.depth));
            path.push("feed", c.x, c.y, -op.depth);
        }
        path.retract();
    }
    return path.moves;
}

/**
 * Chamfer (deburr) with a V-bit or chamfer mill along the outline: the tip sunk so the bevel is
 * `chamferWidth` wide at the top, the tool's centre on the edge (outside: the edge of a part;
 * inside: a hole), a hair below the tip so the point does not rub.
 */
function chamferMoves(op: CamOperation, tool: CamTool, h: Heights): MillMove[] {
    const half = (Math.max(10, Math.min(170, tool.angle || 90)) * Math.PI) / 360;
    const width = Math.max(0.05, op.chamferWidth ?? 0.5);
    const depth = width / Math.tan(half) + 0.05;
    const offset = op.side === "on" ? 0 : (op.side === "outside" ? 1 : -1) * 0.05 * Math.tan(half);
    const rings = offsetRegion(region(closedRings(op.rings)), offset);
    const path = new Path(h);
    for (const r of rings) cutRing(path, oriented(r, op.climb), [-depth], { ramp: op.ramp });
    return path.moves;
}

/**
 * V-carving: a V-bit cuts the shape as deep as its width needs — narrow strokes shallow, wide
 * ones deeper, up to `depth` — by stepping inwards from the outline: at each inset the tool goes
 * down to inset / tan(half angle), the inside beyond `depth` cleared flat at it.
 */
function vcarveMoves(op: CamOperation, tool: CamTool, h: Heights): MillMove[] {
    const half = (Math.max(10, Math.min(170, tool.angle || 60)) * Math.PI) / 360;
    const base = region(closedRings(op.rings));
    const path = new Path(h);
    const step = Math.max(0.02, Math.min(0.2, tool.diameter / 30));
    const maxInset = op.depth * Math.tan(half);
    for (let inset = step; inset < 1000; inset += step) {
        const d = Math.min(inset, maxInset);
        const rings = offsetRegion(base, -d);
        if (rings.length === 0) break;
        const z = -d / Math.tan(half);
        for (const r of rings) cutRing(path, oriented(r, op.climb), [z], { ramp: false });
        if (d >= maxInset) {
            // the floor at full depth: cleared like a pocket with the bit's flat width
            let current = offsetRegion(rings, -Math.max(0.05, tool.diameter * 0.2));
            let guard = 0;
            while (current.length > 0 && guard++ < 2000) {
                for (const r of current) cutRing(path, oriented(r, op.climb), [z], { ramp: false });
                current = offsetRegion(current, -Math.max(0.05, tool.diameter * 0.2));
            }
            break;
        }
    }
    return path.moves;
}

/** A region's separate areas: each outer ring with the holes inside it. */
function separateAreas(rings: Pt[][]): Pt[][][] {
    const outers = rings.filter((r) => ringArea(r) > 0);
    const holes = rings.filter((r) => ringArea(r) <= 0);
    const out = outers.map((o) => [o]);
    for (const h of holes) {
        const owner = out.find((c) => pointInRing(h[0], c[0]));
        owner?.push(h);
    }
    return out;
}

function pointInRing(p: Pt, ring: readonly Pt[]): boolean {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const a = ring[i];
        const b = ring[j];
        if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x)
            inside = !inside;
    }
    return inside;
}
