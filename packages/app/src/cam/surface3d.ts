// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import ClipperLib from "clipper-lib";
import type { CamTool } from "./camTools";
import { offsetRegion, oriented, type Pt } from "./offset";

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
    // the cell staircase smoothed a little (it is within a cell of the true line)
    return offsetRegion(
        out.map((ring) => ring.map((q) => ({ x: q.X / SCALE, y: q.Y / SCALE }))),
        -half,
    );
}

/** The levels from the top down to `bottom`, `step` apart (the last exactly at `bottom`). */
function levelsDown(top: number, bottom: number, step: number): number[] {
    const span = top - bottom;
    if (span <= 1e-6) return [];
    const n = Math.max(1, Math.ceil(span / Math.max(0.05, step) - 1e-9));
    return Array.from({ length: n }, (_, i) => top - (span * (i + 1)) / n);
}

/**
 * 3D roughing: from the top down by `stepDown`, at each level the area where the tip may go that
 * low (the part kept `allowance` away) cleared in rings a step-over apart from the middle out,
 * within the stock (the cutter runs a little past its edge). No deeper than `maxDepth`.
 */
export function rough3d(
    f: HeightField,
    tips: Float32Array,
    tool: CamTool,
    o: { stepDown: number; stepOver: number; maxDepth: number; climb: boolean },
    stock: { minX: number; minY: number; width: number; height: number },
): { z: number; rounds: Pt[][][] }[] {
    const lowest = Math.max(f.bottom, f.top - o.maxDepth);
    const r = tool.diameter / 2;
    const box: Pt[][] = [
        [
            { x: stock.minX - r * 0.8, y: stock.minY - r * 0.8 },
            { x: stock.minX + stock.width + r * 0.8, y: stock.minY - r * 0.8 },
            { x: stock.minX + stock.width + r * 0.8, y: stock.minY + stock.height + r * 0.8 },
            { x: stock.minX - r * 0.8, y: stock.minY + stock.height + r * 0.8 },
        ],
    ];
    const levels: { z: number; rounds: Pt[][][] }[] = [];
    for (const level of levelsDown(f.top, lowest, o.stepDown)) {
        const free = cellsRegion(f, (k) => tips[k] <= level + 1e-6);
        const area = intersect(free, box);
        const rounds: Pt[][][] = [];
        let cur = area;
        while (cur.length > 0 && rounds.length < 2000) {
            rounds.push(cur.map((ring) => oriented(ring, o.climb)));
            cur = offsetRegion(cur, -o.stepOver);
        }
        // from the middle out: the first ring the innermost
        if (rounds.length > 0) levels.push({ z: level, rounds: rounds.reverse() });
    }
    return levels;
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

/**
 * 3D finishing: rows along X (or Y) a step-over apart over the part (and a cutter radius round
 * it), the tip on the surface — zig-zag, from row to row without lifting. Points where the surface
 * runs straight are left out (within 0.005 mm).
 */
export function finish3d(
    f: HeightField,
    tips: Float32Array,
    tool: CamTool,
    o: { stepOver: number; maxDepth: number; alongY: boolean },
    safeZ: number,
): Move3[] {
    const lowest = Math.max(f.bottom, f.top - o.maxDepth);
    // the part's box (where it is above the bottom), a radius round it
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (let r = 0; r < f.rows; r++)
        for (let c = 0; c < f.cols; c++)
            if (f.z[r * f.cols + c] > f.bottom + 1e-6) {
                const x = f.minX + c * f.cell;
                const y = f.minY + r * f.cell;
                x0 = Math.min(x0, x);
                x1 = Math.max(x1, x);
                y0 = Math.min(y0, y);
                y1 = Math.max(y1, y);
            }
    if (!Number.isFinite(x0)) return [];
    const r = tool.diameter / 2;
    x0 -= r;
    y0 -= r;
    x1 += r;
    y1 += r;
    const moves: Move3[] = [];
    const along = o.alongY ? [y0, y1] : [x0, x1];
    const across = o.alongY ? [x0, x1] : [y0, y1];
    const step = Math.max(0.01, o.stepOver);
    const sample = Math.max(0.05, f.cell);
    const rowsN = Math.max(1, Math.ceil((across[1] - across[0]) / step));
    for (let i = 0; i <= rowsN; i++) {
        const a = Math.min(across[1], across[0] + i * step);
        const n = Math.max(1, Math.ceil((along[1] - along[0]) / sample));
        const pts: Move3[] = [];
        for (let j = 0; j <= n; j++) {
            const t = i % 2 === 0 ? j / n : 1 - j / n;
            const b = along[0] + (along[1] - along[0]) * t;
            const x = o.alongY ? a : b;
            const y = o.alongY ? b : a;
            const z = Math.min(f.top, Math.max(lowest, tipAt(f, tips, x, y)));
            pts.push({ type: "feed", x, y, z });
        }
        const kept = simplify(pts, 0.005);
        if (moves.length === 0) {
            const s = kept[0];
            moves.push({ type: "rapid", x: s.x, y: s.y, z: safeZ });
            moves.push({ type: "plunge", x: s.x, y: s.y, z: s.z });
        } else {
            // to the next row: up to the higher of the two ends, across, down
            const last = moves[moves.length - 1];
            const s = kept[0];
            const up = Math.max(last.z, s.z);
            if (up > last.z + 1e-6) moves.push({ type: "feed", x: last.x, y: last.y, z: up });
            moves.push({ type: "feed", x: s.x, y: s.y, z: up });
            if (s.z < up - 1e-6) moves.push({ type: "feed", x: s.x, y: s.y, z: s.z });
        }
        moves.push(...kept.slice(1));
    }
    const last = moves[moves.length - 1];
    if (last) moves.push({ type: "rapid", x: last.x, y: last.y, z: safeZ });
    return moves;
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
