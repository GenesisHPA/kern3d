// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import ClipperLib from "clipper-lib";
import type { CamTool } from "./camTools";
import { offsetRegion, oriented, type Pt, ringArea } from "./offset";

/**
 * 3D milling on a height field: the part (a body's triangles, in the job's coordinates) seen from
 * above as a grid of heights — its top at each point, the stock's bottom where there is none.
 * For a cutter the grid is turned into where its tip may go at each point without cutting into
 * the part ("dropping" the tool's shape onto the surface: the highest the part reaches under it,
 * less the shape's rise there — 0 for a flat end, the ball's curve for a ball). From that:
 * roughing — level by level, the tip's allowed area cleared in rings like a pocket, leaving an
 * allowance; finishing — the surface followed in parallel rows (zig-zag) a step-over apart.
 */

export interface HeightField {
    minX: number;
    minY: number;
    cols: number;
    rows: number;
    cell: number;
    /** The part's top per cell (row-major, row 0 at minY); `bottom` where there is no part. */
    z: Float32Array;
    /** The stock's top (0) and bottom, mm. */
    top: number;
    bottom: number;
}

/**
 * The part's heights over the stock (with a margin round it for the cutter to run off the edge):
 * every triangle facing up rasterised, the highest wins.
 */
export function heightField(
    mesh: { position: ArrayLike<number>; index: ArrayLike<number> },
    stock: { minX: number; minY: number; width: number; height: number; top: number; bottom: number },
    margin = 10,
): HeightField {
    const minX = stock.minX - margin;
    const minY = stock.minY - margin;
    const w = stock.width + 2 * margin;
    const h = stock.height + 2 * margin;
    const cell = Math.max(0.15, Math.sqrt((w * h) / 250_000));
    const cols = Math.ceil(w / cell) + 1;
    const rows = Math.ceil(h / cell) + 1;
    const z = new Float32Array(cols * rows).fill(stock.bottom);
    const p = mesh.position;
    const idx = mesh.index;
    for (let t = 0; t + 2 < idx.length; t += 3) {
        const a = idx[t] * 3;
        const b = idx[t + 1] * 3;
        const c = idx[t + 2] * 3;
        const ax = p[a];
        const ay = p[a + 1];
        const bx = p[b];
        const by = p[b + 1];
        const cx = p[c];
        const cy = p[c + 1];
        const det = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
        if (Math.abs(det) < 1e-12) continue; // seen edge-on (a wall)
        const c0 = Math.max(0, Math.ceil((Math.min(ax, bx, cx) - minX) / cell));
        const c1 = Math.min(cols - 1, Math.floor((Math.max(ax, bx, cx) - minX) / cell));
        const r0 = Math.max(0, Math.ceil((Math.min(ay, by, cy) - minY) / cell));
        const r1 = Math.min(rows - 1, Math.floor((Math.max(ay, by, cy) - minY) / cell));
        for (let r = r0; r <= r1; r++) {
            const y = minY + r * cell;
            for (let col = c0; col <= c1; col++) {
                const x = minX + col * cell;
                const l1 = ((by - cy) * (x - cx) + (cx - bx) * (y - cy)) / det;
                const l2 = ((cy - ay) * (x - cx) + (ax - cx) * (y - cy)) / det;
                const l3 = 1 - l1 - l2;
                if (l1 < -1e-9 || l2 < -1e-9 || l3 < -1e-9) continue;
                const zz = l1 * p[a + 2] + l2 * p[b + 2] + l3 * p[c + 2];
                const k = r * cols + col;
                if (zz > z[k]) z[k] = zz;
            }
        }
    }
    return { minX, minY, cols, rows, cell, z, top: stock.top, bottom: stock.bottom };
}

/** The cutter's rise above its tip at distance d from its axis (flat 0, ball its curve, V its cone). */
function rise(tool: CamTool, d: number): number {
    const r = tool.diameter / 2;
    if (tool.kind === "ball") return r - Math.sqrt(Math.max(0, r * r - d * d));
    if (tool.kind === "bull") {
        const c = Math.min(r, tool.cornerRadius);
        if (d <= r - c) return 0;
        const u = d - (r - c);
        return c - Math.sqrt(Math.max(0, c * c - u * u));
    }
    if (tool.kind === "vbit" || tool.kind === "chamfer" || tool.kind === "drill") {
        const half = ((tool.angle > 0 ? tool.angle : 90) * Math.PI) / 360;
        return d / Math.tan(half);
    }
    return 0;
}

/**
 * Where the cutter's tip may go: per cell the lowest tip height that touches the part nowhere
 * (plus `allowance` all round, as if the part were that much bigger).
 */
const tipCache = new WeakMap<HeightField, Map<string, Float32Array>>();

export function tipHeights(f: HeightField, tool: CamTool, allowance: number): Float32Array {
    const key = `${tool.kind}|${tool.diameter}|${tool.cornerRadius}|${tool.angle}|${allowance}`;
    let cache = tipCache.get(f);
    if (!cache) {
        cache = new Map();
        tipCache.set(f, cache);
    }
    const kept = cache.get(key);
    if (kept) return kept;
    const made = computeTips(f, tool, allowance);
    cache.set(key, made);
    return made;
}

function computeTips(f: HeightField, tool: CamTool, allowance: number): Float32Array {
    const r = tool.diameter / 2 + Math.max(0, allowance);
    const n = Math.ceil(r / f.cell);
    const offsets: { dc: number; dr: number; rise: number }[] = [];
    for (let dr = -n; dr <= n; dr++)
        for (let dc = -n; dc <= n; dc++) {
            const d = Math.hypot(dc, dr) * f.cell;
            if (d > r + 1e-9) continue;
            offsets.push({ dc, dr, rise: rise(tool, Math.max(0, d - Math.max(0, allowance))) });
        }
    const out = new Float32Array(f.z.length).fill(f.bottom);
    const { cols, rows, z } = f;
    for (let row = 0; row < rows; row++)
        for (let col = 0; col < cols; col++) {
            let best = f.bottom;
            for (const o of offsets) {
                const rr = row + o.dr;
                const cc = col + o.dc;
                if (rr < 0 || cc < 0 || rr >= rows || cc >= cols) continue;
                const h = z[rr * cols + cc];
                if (h <= f.bottom) continue;
                const v = h + Math.max(0, allowance) - o.rise;
                if (v > best) best = v;
            }
            out[row * cols + col] = best;
        }
    return out;
}

export interface Move3 {
    type: "rapid" | "feed" | "plunge";
    x: number;
    y: number;
    z: number;
}

/** The cells where `inside` holds, as a region (rows of runs joined), round the cell centres. */
function cellsRegion(f: HeightField, inside: (k: number) => boolean): Pt[][] {
    const SCALE = 10000;
    const paths: { X: number; Y: number }[][] = [];
    const half = f.cell / 2;
    for (let r = 0; r < f.rows; r++) {
        let c = 0;
        while (c < f.cols) {
            if (!inside(r * f.cols + c)) {
                c++;
                continue;
            }
            const start = c;
            while (c < f.cols && inside(r * f.cols + c)) c++;
            const x0 = f.minX + start * f.cell - half;
            const x1 = f.minX + (c - 1) * f.cell + half;
            const y0 = f.minY + r * f.cell - half;
            const y1 = y0 + f.cell;
            paths.push(
                [
                    [x0, y0],
                    [x1, y0],
                    [x1, y1],
                    [x0, y1],
                ].map(([x, y]) => ({ X: Math.round(x * SCALE), Y: Math.round(y * SCALE) })),
            );
        }
    }
    if (paths.length === 0) return [];
    const cl = new ClipperLib.Clipper();
    cl.AddPaths(paths, ClipperLib.PolyType.ptSubject, true);
    const out: { X: number; Y: number }[][] = [];
    cl.Execute(
        ClipperLib.ClipType.ctUnion,
        out,
        ClipperLib.PolyFillType.pftNonZero,
        ClipperLib.PolyFillType.pftNonZero,
    );
    // the cell staircase smoothed a little (it is within a cell of the true line), then thinned:
    // moved in by the tolerance first, so the simplified line never comes nearer the part
    const tol = Math.min(0.02, f.cell * 0.15);
    return offsetRegion(
        out.map((ring) => ring.map((q) => ({ x: q.X / SCALE, y: q.Y / SCALE }))),
        -half - tol,
    )
        .map((ring) => simplifyRing(ring, tol))
        .filter((ring) => ring.length >= 3);
}

/** A closed ring thinned (Douglas–Peucker): no point left more than `tol` off the line kept. */
function simplifyRing(ring: Pt[], tol: number): Pt[] {
    if (ring.length < 8) return ring;
    const keep = new Uint8Array(ring.length);
    // split at the point farthest from the first, simplify both halves
    let far = 0;
    let fd = -1;
    for (let i = 1; i < ring.length; i++) {
        const d = Math.hypot(ring[i].x - ring[0].x, ring[i].y - ring[0].y);
        if (d > fd) {
            fd = d;
            far = i;
        }
    }
    const dp = (a: number, b: number) => {
        const stack: [number, number][] = [[a, b]];
        while (stack.length > 0) {
            const [i, j] = stack.pop()!;
            keep[i] = 1;
            keep[j % ring.length] = 1;
            if (j - i < 2) continue;
            const p = ring[i];
            const q = ring[j % ring.length];
            const dx = q.x - p.x;
            const dy = q.y - p.y;
            const len = Math.hypot(dx, dy) || 1e-12;
            let worst = -1;
            let wi = -1;
            for (let k = i + 1; k < j; k++) {
                const d = Math.abs((ring[k].x - p.x) * dy - (ring[k].y - p.y) * dx) / len;
                if (d > worst) {
                    worst = d;
                    wi = k;
                }
            }
            if (worst > tol) {
                stack.push([i, wi], [wi, j]);
            }
        }
    };
    dp(0, far);
    dp(far, ring.length);
    const out = ring.filter((_, i) => keep[i] === 1);
    return out.length >= 3 ? out : ring;
}

/** The levels from the top down to `bottom`, `step` apart (the last exactly at `bottom`). */
function levelsDown(top: number, bottom: number, step: number): number[] {
    const span = top - bottom;
    if (span <= 1e-6) return [];
    const n = Math.max(1, Math.ceil(span / Math.max(0.05, step) - 1e-9));
    return Array.from({ length: n }, (_, i) => top - (span * (i + 1)) / n);
}

/** One connected area: its outer ring and the holes in it. */
function components(rings: Pt[][]): Pt[][][] {
    const outers = rings.filter((r) => ringArea(r) > 0);
    const holes = rings.filter((r) => ringArea(r) <= 0);
    const out = outers.map((o) => [o]);
    for (const h of holes) {
        const owner = out.find((c) => inRing(h[0], c[0]));
        owner?.push(h);
    }
    return out;
}

function inRing(p: Pt, ring: readonly Pt[]): boolean {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const a = ring[i];
        const b = ring[j];
        if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x)
            inside = !inside;
    }
    return inside;
}

/** One pass of 3D roughing: a level of one area, cleared from `from` down to `z` in `rounds`. */
export interface RoughPass {
    z: number;
    from: number;
    rounds: Pt[][][];
}

/**
 * 3D roughing: from the top down by `stepDown`, at each level the area where the tip may go that
 * low (the part kept `allowance` away) cleared in rings a step-over apart from the middle out,
 * within the stock (the cutter runs a little past its edge). No deeper than `maxDepth`.
 * Area by area (cavity by cavity): an area at a level lies in one area of the level above; each
 * is taken down all its levels before the cutter moves to the next — no hopping over walls
 * between cavities level after level.
 */
export function rough3d(
    f: HeightField,
    tips: Float32Array,
    tool: CamTool,
    o: {
        stepDown: number;
        stepOver: number;
        maxDepth: number;
        climb: boolean;
        /**
         * Step-down finishing («ступенчатая»): the levels a cusp apart (mm, the step's corner off
         * the surface) instead of `stepDown`, and at each only the band the roughing left — where
         * the tip may now go but could not more than `band` higher.
         */
        terrace?: {
            cusp: number;
            band: number;
            /**
             * Where the roughing before it stopped at each cell (the stock left, its height): a
             * band level cuts only where that is above it — not over what the roughing took.
             */
            roughFloor?: Float32Array;
        };
    },
    stock: { minX: number; minY: number; width: number; height: number },
    /** Only here (the curved faces' area, say); the whole stock when undefined. */
    limit?: Pt[][],
): RoughPass[] {
    const lowest = Math.max(f.bottom, f.top - o.maxDepth);
    const levelsAt = o.terrace
        ? terraceLevels(f, o.terrace.cusp, lowest, limit, Math.max(0.05, o.stepDown))
        : withFlats(f, levelsDown(f.top, lowest, o.stepDown), lowest, limit, tips);
    const r = tool.diameter / 2;
    const box: Pt[][] = [
        [
            { x: stock.minX - r * 0.8, y: stock.minY - r * 0.8 },
            { x: stock.minX + stock.width + r * 0.8, y: stock.minY - r * 0.8 },
            { x: stock.minX + stock.width + r * 0.8, y: stock.minY + stock.height + r * 0.8 },
            { x: stock.minX - r * 0.8, y: stock.minY + stock.height + r * 0.8 },
        ],
    ];
    const within = limit ? intersect(box, offsetRegion(limit, r * 0.8)) : box;
    type Node = { z: number; area: Pt[][]; children: Node[]; top?: number };
    const roots: Node[] = [];
    let above: Node[] = [];
    const band = o.terrace?.band;
    const left = o.terrace?.roughFloor;
    // the tool's centre need only come within its radius of what is left: the cells where stock is
    // left over the level, a radius round them
    const reachCells = Math.ceil(tool.diameter / 2 / f.cell);
    // the stock as the levels above have left it (from where the roughing stopped, each level
    // taking its area down to it): a level cuts only round what is still over it — not again
    // over the steps the levels above have already finished
    const cur = left ? Float32Array.from(left) : undefined;
    for (const level of levelsAt) {
        let inBand: (k: number) => boolean;
        if (band === undefined) inBand = (k) => tips[k] <= level + 1e-6;
        else if (!left) inBand = (k) => tips[k] <= level + 1e-6 && tips[k] > level - band;
        else {
            const now = cur ?? left;
            const stock = new Uint8Array(f.z.length);
            for (let k = 0; k < stock.length; k++)
                if (now[k] > level + 0.01 && f.z[k] <= level + 1e-6 && f.z[k] < now[k] - 0.01) stock[k] = 1;
            const near = dilate(f, stock, reachCells);
            inBand = (k) => tips[k] <= level + 1e-6 && tips[k] > level - band && near[k] === 1;
        }
        const free = cellsRegion(f, inBand);
        const here: Node[] = components(intersect(free, within)).map((area) => ({
            z: level,
            area,
            children: [] as Node[],
        }));
        if (cur && here.length > 0) {
            // what this level takes: under the cutter anywhere its centre goes
            const swept = dilate(
                f,
                maskOf(
                    f,
                    here.flatMap((n) => n.area),
                ),
                reachCells,
            );
            for (let k = 0; k < cur.length; k++) if (swept[k] === 1 && cur[k] > level) cur[k] = level;
            // the highest stock the roughing left anywhere under the cutter in the area's box:
            // the cutter comes down to just over it at rapid (not from the top at the plunge
            // feed) — below the level above it, which has cut its whole column (the order the
            // areas are cut in is not the order of the levels: a neighbour's levels above may
            // come later, so not the stock as all the levels above leave it)
            for (const n of here) {
                let c0 = Infinity;
                let c1 = -Infinity;
                let r0 = Infinity;
                let r1 = -Infinity;
                for (const ring of n.area)
                    for (const q of ring) {
                        const c = (q.x - f.minX) / f.cell;
                        const r = (q.y - f.minY) / f.cell;
                        c0 = Math.min(c0, c);
                        c1 = Math.max(c1, c);
                        r0 = Math.min(r0, r);
                        r1 = Math.max(r1, r);
                    }
                const ca = Math.max(0, Math.floor(c0) - reachCells - 1);
                const cb = Math.min(f.cols - 1, Math.ceil(c1) + reachCells + 1);
                const ra = Math.max(0, Math.floor(r0) - reachCells - 1);
                const rb = Math.min(f.rows - 1, Math.ceil(r1) + reachCells + 1);
                let top = level;
                for (let r = ra; r <= rb; r++)
                    for (let c = ca; c <= cb; c++) top = Math.max(top, left![r * f.cols + c]);
                n.top = top;
            }
        }
        for (const n of here) {
            // the area above that holds it (deeper is never wider: it lies in one of them) — the
            // one it overlaps most (an upright wall gives the same outline at both levels, its
            // points on the parent's edge: a point test would be a coin toss)
            let parent: Node | undefined;
            let best = 0;
            for (const a of above) {
                const common = intersect(n.area, a.area).reduce((sum, r) => sum + ringArea(r), 0);
                if (common > best) {
                    best = common;
                    parent = a;
                }
            }
            if (parent) parent.children.push(n);
            else roots.push(n);
        }
        above = here;
    }
    const passes: RoughPass[] = [];
    const walk = (n: Node, from: number) => {
        const rounds: Pt[][][] = [];
        let cur = n.area;
        while (cur.length > 0 && rounds.length < 2000) {
            rounds.push(cur.map((ring) => oriented(ring, o.climb)));
            cur = offsetRegion(cur, -o.stepOver);
        }
        // from the middle out: the first ring the innermost (a band of the step-down finishing
        // is entered just above its own material, not from the top)
        const start =
            band === undefined
                ? from
                : n.top !== undefined
                  ? Math.min(from, n.top)
                  : Math.min(from, n.z + band);
        if (rounds.length > 0) passes.push({ z: n.z, from: start, rounds: rounds.reverse() });
        // the nearest child first, then on (the cutter stays in the cavity going down)
        for (const c of n.children) walk(c, n.z);
    };
    for (const n of roots) walk(n, f.top);
    return passes;
}

function intersect(a: Pt[][], b: Pt[][]): Pt[][] {
    const SCALE = 10000;
    const toI = (rs: Pt[][]) =>
        rs.map((r) => r.map((q) => ({ X: Math.round(q.x * SCALE), Y: Math.round(q.y * SCALE) })));
    const cl = new ClipperLib.Clipper();
    cl.AddPaths(toI(a), ClipperLib.PolyType.ptSubject, true);
    cl.AddPaths(toI(b), ClipperLib.PolyType.ptClip, true);
    const out: { X: number; Y: number }[][] = [];
    cl.Execute(
        ClipperLib.ClipType.ctIntersection,
        out,
        ClipperLib.PolyFillType.pftNonZero,
        ClipperLib.PolyFillType.pftNonZero,
    );
    return out.map((ring) => ring.map((q) => ({ x: q.X / SCALE, y: q.Y / SCALE })));
}

/** The tip height at a point (between cells: the highest of the four around — never into the part). */
function tipAt(f: HeightField, tips: Float32Array, x: number, y: number): number {
    const fc = (x - f.minX) / f.cell;
    const fr = (y - f.minY) / f.cell;
    const c0 = Math.max(0, Math.min(f.cols - 1, Math.floor(fc)));
    const r0 = Math.max(0, Math.min(f.rows - 1, Math.floor(fr)));
    const c1 = Math.min(f.cols - 1, c0 + 1);
    const r1 = Math.min(f.rows - 1, r0 + 1);
    return Math.max(
        tips[r0 * f.cols + c0],
        tips[r0 * f.cols + c1],
        tips[r1 * f.cols + c0],
        tips[r1 * f.cols + c1],
    );
}

/** The slope of the tip's surface at each cell (tangent: rise over run), from its neighbours. */
function slopes(f: HeightField, tips: Float32Array): Float32Array {
    const { cols, rows, cell } = f;
    const out = new Float32Array(cols * rows);
    for (let r = 0; r < rows; r++)
        for (let c = 0; c < cols; c++) {
            const k = r * cols + c;
            const h = tips[k];
            let s = 0;
            // the steepest step to any neighbour (a wall shows as one big step)
            for (const [dr, dc] of [
                [0, 1],
                [0, -1],
                [1, 0],
                [-1, 0],
            ]) {
                const rr = r + dr;
                const cc = c + dc;
                if (rr < 0 || cc < 0 || rr >= rows || cc >= cols) continue;
                s = Math.max(s, Math.abs(tips[rr * cols + cc] - h) / cell);
            }
            out[k] = s;
        }
    return out;
}

/** Cells grouped into connected areas (4-neighbours) where `inside` holds: a label per cell, 0 outside. */
function label(f: HeightField, inside: (k: number) => boolean): Int32Array {
    const { cols, rows } = f;
    const lab = new Int32Array(cols * rows);
    let next = 0;
    const stack: number[] = [];
    for (let k0 = 0; k0 < lab.length; k0++) {
        if (lab[k0] !== 0 || !inside(k0)) continue;
        next++;
        lab[k0] = next;
        stack.push(k0);
        while (stack.length > 0) {
            const k = stack.pop()!;
            const r = Math.floor(k / cols);
            const c = k - r * cols;
            for (const n of [k - 1, k + 1, k - cols, k + cols]) {
                if (n < 0 || n >= lab.length) continue;
                if ((n === k - 1 && c === 0) || (n === k + 1 && c === cols - 1)) continue;
                if (lab[n] !== 0 || !inside(n)) continue;
                lab[n] = next;
                stack.push(n);
            }
        }
    }
    return lab;
}

/**
 * 3D finishing, steep and shallow apart (as CAM does it): where the surface is steeper than
 * `steepDeg`, the walls are followed at constant Z — waterlines a `stepDown` apart, the cutter
 * never riding up and down a wall; the shallow rest (slopes, domes, floors) in rows a step-over
 * apart, area by area (each cavity or plateau on its own) — where a row meets a wall the cutter
 * lifts and goes on in the next row of the same area, never over the wall. Points on a straight
 * run are left out (within 0.005 mm).
 */
export function finish3d(
    f: HeightField,
    tips: Float32Array,
    tool: CamTool,
    o: { stepOver: number; stepDown?: number; maxDepth: number; alongY: boolean; steepDeg?: number },
    safeZ: number,
    /** Only here (the tool's centre within it); everywhere when undefined. */
    limit?: Pt[][],
): Move3[] {
    const lowest = Math.max(f.bottom, f.top - o.maxDepth);
    // steep and shallow overlap a little (5° each way) so no strip between them is left uncut
    const steepDeg = o.steepDeg ?? 40;
    const steepTan = Math.tan(((steepDeg - 5) * Math.PI) / 180);
    const shallowTan = Math.tan(((steepDeg + 5) * Math.PI) / 180);
    const slope = slopes(f, tips);
    const { cols, rows, cell } = f;
    const inLimit = limit ? maskOf(f, limit) : undefined;
    // only where the part is, a cutter radius round it
    const near = new Uint8Array(cols * rows);
    const rc = Math.ceil(tool.diameter / 2 / cell) + 1;
    for (let r = 0; r < rows; r++)
        for (let c = 0; c < cols; c++)
            if (f.z[r * cols + c] > f.bottom + 1e-6)
                for (let dr = -rc; dr <= rc; dr++)
                    for (let dc = -rc; dc <= rc; dc++) {
                        const rr = r + dr;
                        const cc = c + dc;
                        if (rr >= 0 && cc >= 0 && rr < rows && cc < cols) near[rr * cols + cc] = 1;
                    }
    // the part's own walls and ledges (steep on the part, not on the tip's surface: a ball
    // rounds a small ledge off, and a row would ride over it), and every tip place from which
    // the cutter reaches one — no rows there: the waterlines take the walls and ledges
    const partSlope = slopes(f, f.z);
    const partSteep = Math.tan((steepDeg * Math.PI) / 180);
    const nearWall = new Uint8Array(cols * rows);
    const rw = Math.ceil(tool.diameter / 2 / cell);
    for (let r = 0; r < rows; r++)
        for (let c = 0; c < cols; c++) {
            const k = r * cols + c;
            if (partSlope[k] <= partSteep || f.z[k] <= f.bottom + 1e-6) continue;
            for (let dr = -rw; dr <= rw; dr++)
                for (let dc = -rw; dc <= rw; dc++) {
                    if (dr * dr + dc * dc > rw * rw) continue;
                    const rr = r + dr;
                    const cc = c + dc;
                    if (rr < 0 || cc < 0 || rr >= rows || cc >= cols) continue;
                    // a wall rising above the cutter there — not an edge the surface drops away at
                    // (a plateau is finished right up to its edge)
                    const n = rr * cols + cc;
                    if (f.z[k] > tips[n] + 0.2) nearWall[n] = 1;
                }
        }
    // rows only over the part itself (round it the walls are the waterlines' work, and the
    // ground beside the part the roughing's and the outline's)
    const shallow = (k: number) =>
        (!inLimit || inLimit[k] === 1) &&
        f.z[k] > f.bottom + 1e-6 &&
        nearWall[k] === 0 &&
        slope[k] <= shallowTan &&
        tips[k] >= lowest - 1e-6;
    const cellOf = (x: number, y: number) => {
        const c = Math.max(0, Math.min(cols - 1, Math.round((x - f.minX) / cell)));
        const r = Math.max(0, Math.min(rows - 1, Math.round((y - f.minY) / cell)));
        return r * cols + c;
    };
    const z = (x: number, y: number) => Math.min(f.top, Math.max(lowest, tipAt(f, tips, x, y)));
    const moves: Move3[] = [];
    const here = () => moves[moves.length - 1];
    /** Off the surface, over, down onto the next run's start. */
    const goTo = (p: Move3) => {
        const last = here();
        if (last) moves.push({ type: "rapid", x: last.x, y: last.y, z: safeZ });
        moves.push({ type: "rapid", x: p.x, y: p.y, z: safeZ });
        moves.push({ type: "plunge", x: p.x, y: p.y, z: p.z });
    };
    /** Next run: within reach (a short step, nothing higher between) at feed, else lifted. */
    const link = (p: Move3) => {
        const last = here();
        if (last && last.type !== "rapid") {
            const d = Math.hypot(p.x - last.x, p.y - last.y);
            // a short step, and not up or down a wall (that is what the lift is for)
            if (d <= o.stepOver * 2.5 + cell && Math.abs(p.z - last.z) <= 0.1) {
                const n = Math.max(1, Math.ceil(d / cell));
                let high = Math.max(last.z, p.z);
                for (let i = 1; i < n; i++) {
                    const t = i / n;
                    high = Math.max(high, z(last.x + (p.x - last.x) * t, last.y + (p.y - last.y) * t));
                }
                if (high <= Math.max(last.z, p.z) + 0.05) {
                    moves.push({ type: "feed", x: p.x, y: p.y, z: p.z });
                    return;
                }
            }
        }
        goTo(p);
    };
    const minRun = Math.max(cell * 3, 0.5);

    // ---- shallow: rows, area by area
    const areas = label(f, shallow);
    const runsOf = new Map<number, Move3[][]>();
    const along = o.alongY ? "y" : "x";
    const lo = { x: f.minX, y: f.minY };
    const hi = { x: f.minX + (cols - 1) * cell, y: f.minY + (rows - 1) * cell };
    const step = Math.max(0.01, o.stepOver);
    const across = along === "x" ? "y" : "x";
    const rowsN = Math.floor((hi[across] - lo[across]) / step);
    for (let i = 0; i <= rowsN; i++) {
        const a = lo[across] + i * step;
        const n = Math.ceil((hi[along] - lo[along]) / cell);
        let run: Move3[] = [];
        let runArea = 0;
        const flush = () => {
            if (run.length >= 2) {
                const len = Math.hypot(run[run.length - 1].x - run[0].x, run[run.length - 1].y - run[0].y);
                if (len >= minRun) {
                    const list = runsOf.get(runArea) ?? [];
                    list.push(simplify(run, 0.005));
                    runsOf.set(runArea, list);
                }
            }
            run = [];
        };
        for (let j = 0; j <= n; j++) {
            const b = lo[along] + j * cell;
            const x = along === "x" ? b : a;
            const y = along === "x" ? a : b;
            const k = cellOf(x, y);
            const ar = areas[k];
            if (ar === 0 || ar !== runArea) {
                flush();
                runArea = ar;
            }
            if (ar !== 0) run.push({ type: "feed", x, y, z: z(x, y) });
        }
        flush();
    }
    for (const runs of runsOf.values()) {
        // zig-zag within the area: every other run the other way
        runs.forEach((r, i) => {
            const pts = i % 2 === 0 ? r : [...r].reverse();
            link(pts[0]);
            for (const p of pts.slice(1)) moves.push(p);
        });
    }

    // ---- steep: waterlines, a step down apart, only along the steep stretches
    const dz = Math.max(0.05, o.stepDown ?? o.stepOver);
    // the steps' own heights too (a ledge's top, a floor): the waterline runs exactly along them
    const flats = new Map<number, number>();
    for (let k = 0; k < f.z.length; k++)
        if (f.z[k] > f.bottom + 1e-6 && partSlope[k] < 0.02) {
            const zz = Math.round(f.z[k] * 50) / 50;
            flats.set(zz, (flats.get(zz) ?? 0) + 1);
        }
    const levelsW = [...levelsDown(f.top, lowest, dz)];
    for (const [zz, n] of flats)
        if (n >= 20 && zz < f.top - 0.01 && zz >= lowest && !levelsW.some((l) => Math.abs(l - zz) < 0.02))
            levelsW.push(zz);
    levelsW.sort((a, b) => b - a);
    for (const level of levelsW) {
        const rings = cellsRegion(f, (k) => tips[k] <= level + 1e-6);
        for (const ring of rings) {
            if (ring.length < 3) continue;
            const pts = [...ring, ring[0]];
            let run: Move3[] = [];
            const flushRun = () => {
                if (run.length >= 2) {
                    const len = run.reduce(
                        (s, p, i) => (i ? s + Math.hypot(p.x - run[i - 1].x, p.y - run[i - 1].y) : 0),
                        0,
                    );
                    if (len >= minRun) {
                        link(run[0]);
                        for (const p of run.slice(1)) moves.push(p);
                    }
                }
                run = [];
            };
            for (const p of pts) {
                // the wall next to this point (a cell or two outwards) is steep
                const k = cellOf(p.x, p.y);
                const steepHere =
                    (!inLimit || inLimit[k] === 1) &&
                    near[k] === 1 &&
                    (slope[k] > steepTan || nearWall[k] === 1);
                if (steepHere) run.push({ type: "feed", x: p.x, y: p.y, z: level });
                else flushRun();
            }
            flushRun();
        }
    }
    const last = here();
    if (last) moves.push({ type: "rapid", x: last.x, y: last.y, z: safeZ });
    return moves;
}

/**
 * The roughing's levels with the part's flat areas added (each flat's height plus what the
 * roughing leaves on it): fixed steps miss a flat between two levels and leave more on it.
 */
function withFlats(
    f: HeightField,
    levels: number[],
    lowest: number,
    limit: Pt[][] | undefined,
    tips: Float32Array,
): number[] {
    const mask = limit ? maskOf(f, limit) : undefined;
    const partSlope = slopes(f, f.z);
    const count = new Map<number, number>();
    for (let k = 0; k < f.z.length; k++) {
        if (mask && mask[k] === 0) continue;
        if (f.z[k] <= f.bottom + 1e-6 || partSlope[k] > 0.02) continue;
        // the tip's height on the flat: the flat plus the allowance the tips were made with
        const z = Math.round(tips[k] * 50) / 50;
        count.set(z, (count.get(z) ?? 0) + 1);
    }
    const out = [...levels];
    for (const [z, n] of count)
        if (n >= 20 && z < f.top - 0.01 && z >= lowest && !out.some((l) => Math.abs(l - z) < 0.05))
            out.push(z);
    return out.sort((a, b) => b - a);
}

/**
 * Step-down finishing levels: from the top down, each step as big as the cusp lets it be — on a
 * surface sloping α the step's corner stands `dz·cos α` off it, so where the part is gentle the
 * steps get fine, where it is steep coarse (up to `maxStep`); the flats get a level of their own
 * exactly at their height.
 */
function terraceLevels(
    f: HeightField,
    cusp: number,
    lowest: number,
    limit: Pt[][] | undefined,
    maxStep: number,
): number[] {
    const mask = limit ? maskOf(f, limit) : undefined;
    const partSlope = slopes(f, f.z);
    const cells: { z: number; cos: number }[] = [];
    const flats = new Map<number, number>();
    for (let k = 0; k < f.z.length; k++) {
        if (mask && mask[k] === 0) continue;
        if (f.z[k] <= f.bottom + 1e-6) continue;
        const t = partSlope[k];
        if (t < 0.09) {
            const z = Math.round(f.z[k] * 50) / 50;
            flats.set(z, (flats.get(z) ?? 0) + 1);
        } else cells.push({ z: f.z[k], cos: 1 / Math.sqrt(1 + t * t) });
    }
    cells.sort((a, b) => b.z - a.z);
    const minStep = Math.max(0.02, cusp);
    const levels: number[] = [];
    let z = f.top;
    let i = 0;
    while (z > lowest + 1e-6) {
        while (i < cells.length && cells[i].z >= z) i++;
        let dz = maxStep;
        for (;;) {
            let worst = 0;
            for (let j = i; j < cells.length && cells[j].z > z - dz; j++)
                worst = Math.max(worst, cells[j].cos);
            if (dz * worst <= cusp || dz <= minStep) break;
            dz = Math.max(minStep, dz * 0.7);
        }
        z = Math.max(lowest, z - dz);
        levels.push(z);
    }
    for (const [fz, n] of flats)
        if (n >= 20 && fz < f.top - 0.01 && fz >= lowest && !levels.some((l) => Math.abs(l - fz) < 0.01))
            levels.push(fz);
    return levels.sort((a, b) => b - a);
}

/** The cells whose centre is inside the rings (even-odd), row by row. */
function maskOf(f: HeightField, rings: readonly Pt[][]): Uint8Array {
    const { cols, rows, cell } = f;
    const out = new Uint8Array(cols * rows);
    for (let r = 0; r < rows; r++) {
        const y = f.minY + r * cell;
        const xs: number[] = [];
        for (const ring of rings)
            for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
                const a = ring[i];
                const b = ring[j];
                if (a.y > y !== b.y > y) xs.push(a.x + ((y - a.y) * (b.x - a.x)) / (b.y - a.y));
            }
        xs.sort((p, q) => p - q);
        for (let k = 0; k + 1 < xs.length; k += 2) {
            const c0 = Math.max(0, Math.ceil((xs[k] - f.minX) / cell));
            const c1 = Math.min(cols - 1, Math.floor((xs[k + 1] - f.minX) / cell));
            for (let c = c0; c <= c1; c++) out[r * cols + c] = 1;
        }
    }
    return out;
}

/** Points on a straight run left out (the line stays within `tol`). */
function simplify(pts: Move3[], tol: number): Move3[] {
    if (pts.length <= 2) return pts;
    const out: Move3[] = [pts[0]];
    let anchor = pts[0];
    for (let i = 1; i < pts.length - 1; i++) {
        const next = pts[i + 1];
        // is pts[i] on the line anchor → next?
        const dx = next.x - anchor.x;
        const dy = next.y - anchor.y;
        const dz = next.z - anchor.z;
        const len2 = dx * dx + dy * dy + dz * dz;
        const t =
            len2 > 0
                ? ((pts[i].x - anchor.x) * dx + (pts[i].y - anchor.y) * dy + (pts[i].z - anchor.z) * dz) /
                  len2
                : 0;
        const ex = anchor.x + dx * t - pts[i].x;
        const ey = anchor.y + dy * t - pts[i].y;
        const ez = anchor.z + dz * t - pts[i].z;
        if (Math.hypot(ex, ey, ez) > tol) {
            out.push(pts[i]);
            anchor = pts[i];
        }
    }
    out.push(pts[pts.length - 1]);
    return out;
}

/** The cells within `n` cells (a disk) of a marked one. */
function dilate(f: HeightField, marked: Uint8Array, n: number): Uint8Array {
    const { cols, rows } = f;
    const out = new Uint8Array(marked.length);
    const offsets: number[][] = [];
    for (let dr = -n; dr <= n; dr++)
        for (let dc = -n; dc <= n; dc++) if (dr * dr + dc * dc <= n * n) offsets.push([dr, dc]);
    for (let r = 0; r < rows; r++)
        for (let c = 0; c < cols; c++) {
            if (marked[r * cols + c] === 0) continue;
            for (const [dr, dc] of offsets) {
                const rr = r + dr;
                const cc = c + dc;
                if (rr >= 0 && cc >= 0 && rr < rows && cc < cols) out[rr * cols + cc] = 1;
            }
        }
    return out;
}

/**
 * Where a 3D roughing stops at each cell: the lowest of its levels the cutter (its tips, the
 * allowance in them) gets down to there — the stock it leaves over the part.
 */
export function roughFloorOf(f: HeightField, tips: Float32Array, levels: readonly number[]): Float32Array {
    const sorted = [...levels].sort((a, b) => a - b);
    const out = new Float32Array(tips.length).fill(f.top);
    for (let k = 0; k < tips.length; k++) {
        // the lowest level at or above the tip's height
        for (const l of sorted)
            if (l >= tips[k] - 1e-6) {
                out[k] = l;
                break;
            }
    }
    return out;
}

/** The levels a 3D roughing takes (with its flats), for the stock it leaves. */
export function roughLevels(
    f: HeightField,
    tips: Float32Array,
    stepDown: number,
    maxDepth: number,
    limit?: Pt[][],
): number[] {
    const lowest = Math.max(f.bottom, f.top - maxDepth);
    return withFlats(f, levelsDown(f.top, lowest, stepDown), lowest, limit, tips);
}

/**
 * The height a cutter may hop across at between two points: over every cell on the way the
 * highest of the part (the tip's own height there) and the stock left under the whole cutter
 * (`stock`, inside `limit`; the stock's top outside it), plus `clearance`.
 */
export function linkHeights(
    f: HeightField,
    tips: Float32Array,
    stock: Float32Array,
    tool: CamTool,
    limit: Pt[][] | undefined,
    clearance: number,
): (a: Pt, b: Pt) => number {
    const inLimit = limit ? maskOf(f, limit) : undefined;
    const { cols, rows, cell } = f;
    // the stock under the cutter's disk: the highest of it within its radius
    const n = Math.ceil(tool.diameter / 2 / cell);
    const top = new Float32Array(stock.length);
    for (let k = 0; k < stock.length; k++) top[k] = inLimit && inLimit[k] === 0 ? f.top : stock[k];
    const under = new Float32Array(stock.length).fill(-Infinity);
    for (let r = 0; r < rows; r++)
        for (let c = 0; c < cols; c++) {
            let m = -Infinity;
            for (let dr = -n; dr <= n; dr++) {
                const rr = r + dr;
                if (rr < 0 || rr >= rows) continue;
                const w = Math.floor(Math.sqrt(Math.max(0, n * n - dr * dr)));
                for (let dc = -w; dc <= w; dc++) {
                    const cc = c + dc;
                    if (cc < 0 || cc >= cols) continue;
                    const v = top[rr * cols + cc];
                    if (v > m) m = v;
                }
            }
            under[r * cols + c] = Math.max(m, tips[r * cols + c]);
        }
    return (a, b) => {
        const d = Math.hypot(b.x - a.x, b.y - a.y);
        const steps = Math.max(1, Math.ceil(d / cell));
        let hi = -Infinity;
        for (let i = 0; i <= steps; i++) {
            const x = a.x + ((b.x - a.x) * i) / steps;
            const y = a.y + ((b.y - a.y) * i) / steps;
            const c = Math.round((x - f.minX) / cell);
            const r = Math.round((y - f.minY) / cell);
            // off the grid: the stock's top
            const v = c < 0 || r < 0 || c >= cols || r >= rows ? f.top : under[r * cols + c];
            if (v > hi) hi = v;
        }
        return hi + clearance;
    };
}
