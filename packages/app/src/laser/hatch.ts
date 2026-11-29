// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { apply, type LaserPath, type Pt, pathsBounds, rotation } from "./geometry";
import type { LaserOperation } from "./laserData";
import { orderPaths } from "./pathOrder";

export interface HatchSegment {
    from: Pt;
    to: Pt;
}

export interface HatchLineOptions {
    /** No line comes closer than this to any outline, mm (EzCAD's «отступ от края»). */
    edgeOffset?: number;
    /** Every line runs the same way (back to its start with the laser off) instead of zig-zag. */
    unidirectional?: boolean;
}

/**
 * Hatch lines filling the closed paths by the even-odd rule: scanlines `interval` apart at
 * `angleDeg` (0 = along x), each cut where it crosses the outlines and kept between alternate
 * crossings — so a hole inside a shape stays empty. Lines run bidirectionally (every other one
 * reversed, unless `unidirectional`) and come in scan order, which keeps the moves between them
 * short. Every path of three points or more is taken as a closed loop (`stitchPaths` decides
 * which open ones may be).
 */
export function hatchPaths(
    paths: readonly LaserPath[],
    interval: number,
    angleDeg: number,
    options: HatchLineOptions = {},
): HatchSegment[] {
    if (!(interval > 0)) return [];
    // turn the outlines so the hatch runs along x, hatch, and turn the result back
    const toLocal = rotation(-angleDeg);
    const toWorld = rotation(angleDeg);
    const local = paths
        .filter((p) => p.points.length > 2)
        .map((p) => ({ closed: true, points: p.points.map((q) => apply(toLocal, q)) }));
    const bounds = pathsBounds(local);
    if (!(bounds.minY <= bounds.maxY)) return [];
    const edges = edgesOf(local);
    const offset = Math.max(0, options.edgeOffset ?? 0);
    const keepOut = offset > 0 ? allEdgesOf(local) : [];
    const segments: HatchSegment[] = [];
    // the first line half an interval in, so a fill is centred on its outline
    const count = Math.floor((bounds.maxY - bounds.minY) / interval + 0.5);
    const start = bounds.minY + (bounds.maxY - bounds.minY - (count - 1) * interval) / 2;
    let row = 0;
    for (let k = 0; k < Math.max(count, 1); k++) {
        const y = count <= 0 ? (bounds.minY + bounds.maxY) / 2 : start + k * interval;
        const xs = crossings(edges, y);
        if (xs.length < 2) continue;
        let spans: [number, number][] = [];
        for (let j = 0; j + 1 < xs.length; j += 2) spans.push([xs[j], xs[j + 1]]);
        if (offset > 0) spans = subtract(spans, forbidden(keepOut, y, offset));
        const line: HatchSegment[] = [];
        for (const [x0, x1] of spans) {
            if (x1 - x0 > 1e-9) line.push({ from: { x: x0, y }, to: { x: x1, y } });
        }
        if (line.length === 0) continue;
        if (row % 2 === 1 && options.unidirectional !== true) {
            line.reverse();
            for (const s of line) [s.from, s.to] = [s.to, s.from];
        }
        row++;
        for (const s of line) segments.push({ from: apply(toWorld, s.from), to: apply(toWorld, s.to) });
    }
    return segments;
}

type Edge = [x1: number, y1: number, x2: number, y2: number];

function edgesOf(paths: readonly LaserPath[]): Edge[] {
    const edges: Edge[] = [];
    for (const path of paths) {
        const pts = path.points;
        for (let i = 0; i < pts.length; i++) {
            const a = pts[i];
            const b = pts[(i + 1) % pts.length];
            if (a.y !== b.y) edges.push([a.x, a.y, b.x, b.y]);
        }
    }
    return edges;
}

/** Where the line at `y` crosses the edges, sorted; half-open in y so a vertex counts once. */
function crossings(edges: readonly Edge[], y: number): number[] {
    const xs: number[] = [];
    for (const [x1, y1, x2, y2] of edges) {
        if (y1 <= y === y2 <= y) continue;
        xs.push(x1 + ((y - y1) / (y2 - y1)) * (x2 - x1));
    }
    return xs.sort((a, b) => a - b);
}

/** Every edge, horizontal ones too: what the edge offset keeps clear of. */
function allEdgesOf(paths: readonly LaserPath[]): Edge[] {
    const edges: Edge[] = [];
    for (const path of paths) {
        const pts = path.points;
        for (let i = 0; i < pts.length; i++) {
            const a = pts[i];
            const b = pts[(i + 1) % pts.length];
            edges.push([a.x, a.y, b.x, b.y]);
        }
    }
    return edges;
}

/**
 * The stretches of the line at `y` nearer than `d` to some edge, merged and sorted: each edge's
 * "capsule" (the points within d of it) is convex, so it cuts the line in one interval — the
 * hull of what its two end discs and its middle band cut.
 */
function forbidden(edges: readonly Edge[], y: number, d: number): [number, number][] {
    const out: [number, number][] = [];
    for (const [x1, y1, x2, y2] of edges) {
        if (y < Math.min(y1, y2) - d || y > Math.max(y1, y2) + d) continue;
        let lo = Infinity;
        let hi = -Infinity;
        for (const [cx, cy] of [
            [x1, y1],
            [x2, y2],
        ]) {
            const dy = y - cy;
            if (Math.abs(dy) < d) {
                const h = Math.sqrt(d * d - dy * dy);
                lo = Math.min(lo, cx - h);
                hi = Math.max(hi, cx + h);
            }
        }
        const len = Math.hypot(x2 - x1, y2 - y1);
        if (len > 0) {
            const nx = (-(y2 - y1) / len) * d;
            const ny = ((x2 - x1) / len) * d;
            const quad: [number, number][] = [
                [x1 + nx, y1 + ny],
                [x2 + nx, y2 + ny],
                [x2 - nx, y2 - ny],
                [x1 - nx, y1 - ny],
            ];
            for (let i = 0; i < 4; i++) {
                const [px, py] = quad[i];
                const [qx, qy] = quad[(i + 1) % 4];
                if ((py - y) * (qy - y) > 0 || py === qy) continue;
                const x = px + ((y - py) / (qy - py)) * (qx - px);
                lo = Math.min(lo, x);
                hi = Math.max(hi, x);
            }
        }
        if (lo < hi) out.push([lo, hi]);
    }
    out.sort((a, b) => a[0] - b[0]);
    const merged: [number, number][] = [];
    for (const r of out) {
        const last = merged[merged.length - 1];
        if (last !== undefined && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
        else merged.push([r[0], r[1]]);
    }
    return merged;
}

/** `spans` with the (sorted, disjoint) `cuts` taken out. */
function subtract(spans: readonly [number, number][], cuts: readonly [number, number][]): [number, number][] {
    if (cuts.length === 0) return [...spans];
    const out: [number, number][] = [];
    for (const [a, b] of spans) {
        let from = a;
        for (const [c0, c1] of cuts) {
            if (c1 <= from) continue;
            if (c0 >= b) break;
            if (c0 > from) out.push([from, c0]);
            from = Math.max(from, c1);
            if (from >= b) break;
        }
        if (from < b) out.push([from, b]);
    }
    return out;
}

// ---- gap stitching --------------------------------------------------------------------------

/** Ends of open paths closer than this are joined before a fill, mm. */
export const DEFAULT_STITCH_TOLERANCE = 0.1;

export interface StitchResult {
    /** Closed loops: the closed paths as they were, and open ones joined end to end into rings. */
    loops: LaserPath[];
    /** What could not be closed within the tolerance — left out of the fill, never closed by force. */
    open: LaserPath[];
}

/**
 * Hand-drawn line art comes as loose strokes whose ends nearly meet: joins open paths whose
 * ends lie within `tolerance` of each other (either way round) into chains, and a chain whose
 * two ends meet into a closed loop. A chain that stays open is reported, not closed with a
 * straight line across the drawing.
 */
export function stitchPaths(paths: readonly LaserPath[], tolerance: number): StitchResult {
    const tol = Math.max(0, Number.isFinite(tolerance) ? tolerance : 0);
    const loops: LaserPath[] = [];
    const chains: Pt[][] = [];
    for (const p of paths) {
        if (p.points.length < 2) continue;
        if (p.closed) {
            if (p.points.length > 2) loops.push(p);
            continue;
        }
        chains.push([...p.points]);
    }
    const alive = new Uint8Array(chains.length).fill(1);
    const cell = Math.max(tol, 1e-6) * 2;
    const grid = new Map<string, number[]>();
    const keyOf = (x: number, y: number) => `${Math.floor(x / cell)},${Math.floor(y / cell)}`;
    const index = (i: number) => {
        for (const p of [chains[i][0], chains[i][chains[i].length - 1]]) {
            const k = keyOf(p.x, p.y);
            const list = grid.get(k);
            if (list === undefined) grid.set(k, [i]);
            else list.push(i);
        }
    };
    chains.forEach((_, i) => index(i));
    const near = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y) <= tol;
    /** The nearest end of another live chain within the tolerance of `p`. */
    const nearest = (p: Pt, self: number): { chain: number; atStart: boolean } | undefined => {
        const cx = Math.floor(p.x / cell);
        const cy = Math.floor(p.y / cell);
        let best: { chain: number; atStart: boolean } | undefined;
        let bestD = Infinity;
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                for (const j of grid.get(`${cx + dx},${cy + dy}`) ?? []) {
                    if (j === self || alive[j] === 0) continue;
                    const c = chains[j];
                    for (const atStart of [true, false]) {
                        const q = atStart ? c[0] : c[c.length - 1];
                        const d = Math.hypot(p.x - q.x, p.y - q.y);
                        if (d <= tol && d < bestD) {
                            bestD = d;
                            best = { chain: j, atStart };
                        }
                    }
                }
            }
        }
        return best;
    };
    const open: LaserPath[] = [];
    for (let i = 0; i < chains.length; i++) {
        if (alive[i] === 0) continue;
        alive[i] = 0; // out of the index while it grows
        let chain = chains[i];
        for (let side = 0; side < 2; side++) {
            for (;;) {
                const tail = chain[chain.length - 1];
                if (chain.length > 2 && near(tail, chain[0])) break;
                const next = nearest(tail, i);
                if (next === undefined) break;
                alive[next.chain] = 0;
                const other = chains[next.chain];
                const add = next.atStart ? other : [...other].reverse();
                chain = chain.concat(add[0].x === tail.x && add[0].y === tail.y ? add.slice(1) : add);
            }
            chain.reverse();
        }
        const ends = chain.length > 2 && near(chain[0], chain[chain.length - 1]);
        if (ends) {
            const ring = Math.hypot(
                chain[0].x - chain[chain.length - 1].x,
                chain[0].y - chain[chain.length - 1].y,
            );
            loops.push({ closed: true, points: ring === 0 ? chain.slice(0, -1) : chain });
        } else open.push({ closed: false, points: chain });
    }
    return { loops, open };
}

// ---- a fill, as burnt -----------------------------------------------------------------------

export type FillSettings = Pick<
    LaserOperation,
    | "fillInterval"
    | "fillAngle"
    | "fillOutline"
    | "fillCross"
    | "fillAngleStep"
    | "fillEdgeOffset"
    | "fillStitch"
    | "fillUnidirectional"
    | "fillOutlineFirst"
>;

/** The hatch directions of one pass: the angle, turned by the step each pass, and its cross. */
export function fillAngles(
    op: Pick<FillSettings, "fillAngle" | "fillAngleStep" | "fillCross">,
    objectAngle: number,
    pass = 0,
): number[] {
    const a = op.fillAngle + objectAngle + pass * (op.fillAngleStep ?? 0);
    return op.fillCross === true ? [a, a + 90] : [a];
}

export interface FillPlan {
    /** Hatch lines, two points each, in burn order. */
    hatch: Pt[][];
    /** The outline traced with the hatch («обвести контур»), empty when not asked. */
    outline: Pt[][];
    /** Open paths no stitch closed: not filled (traced only with the outline). */
    open: number;
}

/**
 * One pass of a fill over `paths` (bed mm): the outlines stitched (see `stitchPaths`), each of
 * the pass's hatch directions in turn, and the outline before or after when asked.
 */
export function fillPlan(
    paths: readonly LaserPath[],
    op: FillSettings,
    objectAngle: number,
    pass = 0,
): FillPlan {
    const { loops, open } = stitchPaths(paths, op.fillStitch ?? DEFAULT_STITCH_TOLERANCE);
    const options: HatchLineOptions = {
        edgeOffset: op.fillEdgeOffset,
        unidirectional: op.fillUnidirectional === true,
    };
    const hatch: Pt[][] = [];
    for (const angle of fillAngles(op, objectAngle, pass)) {
        for (const s of hatchPaths(loops, op.fillInterval, angle, options)) hatch.push([s.from, s.to]);
    }
    const outline = op.fillOutline === true ? [...loops, ...open] : [];
    const start = op.fillOutlineFirst === true ? undefined : hatch.at(-1)?.[1];
    return { hatch, outline: outline.length > 0 ? orderPaths(outline, start) : [], open: open.length };
}

/** A fill pass as the polylines to burn, in order: outline first when asked, else after. */
export function fillPolylines(
    paths: readonly LaserPath[],
    op: FillSettings,
    objectAngle: number,
    pass = 0,
): Pt[][] {
    const plan = fillPlan(paths, op, objectAngle, pass);
    return op.fillOutlineFirst === true ? [...plan.outline, ...plan.hatch] : [...plan.hatch, ...plan.outline];
}

/** Whether passes differ (the angle turns each pass), so each must be worked out on its own. */
export function passesDiffer(op: FillSettings & { passes: number; mode: string }): boolean {
    return op.mode === "fill" && op.passes > 1 && (op.fillAngleStep ?? 0) % 360 !== 0;
}
