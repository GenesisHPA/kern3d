// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

/**
 * Adaptive clearing (constant engagement) of one connected area of a pocket — our own
 * implementation of the idea known from FreeCAD's Path «Adaptive» (no code taken from it): the
 * cutter enters by a helix where the area is widest, then walks in short steps along the edge of
 * what it has cleared, choosing at every step the turn at which the new material it takes is a
 * strip no wider than the step-over — the gentlest turn into the material that does, away from it
 * when even going straight would take more. So it never takes the full width a ring-by-ring
 * pocket takes in an inside corner, nor slots: a place it cannot get into within that load it
 * leaves. What is cleared is kept on a raster of the area; a walk ends where it runs out of
 * material (or could only go on overloaded), the next one starts where cleared ground meets
 * material, nearest first, reached at depth when the way there is cleared ground, else over the
 * top. Last, the cutter goes once round the area's edge (an even wall), slowed in proportion
 * where the scallops the walks left against it load it more than the step-over.
 *
 * Careful by design: the cutter's centre never leaves the area it is given (the pocket's centres,
 * the wall allowance already off); no walk step takes more than the step-over's strip; the round
 * of the walls is cut slower where it would (down to a quarter of the feed) and the plan is given
 * up where it would load the cutter three times over, as it is for an area too narrow for the
 * helix or one the walks leave more than 1 % of — the caller cuts such an area ring by ring.
 */

import { fitArcs } from "./arcFit";
import { offsetRegion, oriented, type Pt, ringArea } from "./offset";

export interface AdaptivePass {
    /**
     * How the cutter gets to the pass's first point: «down» — at depth, straight over cleared
     * ground; «hop» — just over the level above, straight over the area (cleared there by the
     * same plan); «lift» — over the top.
     */
    link: "down" | "hop" | "lift";
    pts: Pt[];
    /** Per cut (from the second point): the share of the feed it takes (1 — full feed). */
    feed: number[];
}

export interface AdaptivePlan {
    /** The helix: its centre and the radius the cutter's centre goes round at. */
    entry: { x: number; y: number; r: number };
    passes: AdaptivePass[];
    /** Material the plan leaves within the cutter's reach, mm² (raster crumbs). */
    rest: number;
    /** All the material within reach, mm². */
    total: number;
    /** The highest load a cut takes, as a multiple of the step-over's strip (before slowing). */
    worstLoad: number;
    /** Why the walks ended (for tuning and the tests). */
    ends: Record<"overload" | "idle" | "limit", number>;
}

export interface AdaptiveOptions {
    /** Climb milling: the material on the cutter's right as it goes (spindle clockwise). */
    climb: boolean;
    /** Step along the path, mm (default: a twelfth of the cutter, 0.15…1 mm). */
    step?: number;
    /** Raster cell, mm (default: an eightieth of the cutter, 0.02…0.1 mm). */
    cell?: number;
}

const MAX_CELLS = 12_000_000;
/** The turns tried at every step, degrees from the way the cutter goes (+ towards the material). */
const TURNS = Array.from({ length: 15 }, (_, k) => -150 + k * 15);
/** Steps in a row that cut nothing before a walk ends (rounding a corner of the material). */
const IDLE = 4;
/** A load this many times the step-over is never cut; over 1 (the walls' round) slower. */
const OVERLOAD = 10;
/** The walls' round never slower than this share of the feed. */
const MIN_FEED = 0.15;
/** The share of the material within reach a plan may leave (else rings are the way). */
const REST = 0.01;
const BLOCK = 32;

/**
 * The plan for one connected area of the cutter's centres (`centres`: outer ring
 * counter-clockwise, islands clockwise), for a cutter of `radius` taking strips `stepOver` wide.
 * Undefined when the area is too narrow for it or the walks cannot clear it within the load
 * (the caller keeps to rings there).
 */
export function adaptivePlan(
    centres: readonly Pt[][],
    radius: number,
    stepOver: number,
    opts: AdaptiveOptions,
): AdaptivePlan | undefined {
    if (centres.length === 0 || radius <= 0 || stepOver <= 0) return undefined;
    // the editor asks again on every change of the job: the same area, cutter and step — the
    // same plan (a large one takes seconds)
    const key = JSON.stringify([centres, radius, stepOver, opts.climb, opts.step, opts.cell]);
    if (cache.has(key)) {
        const hit = cache.get(key);
        cache.delete(key);
        cache.set(key, hit);
        return hit;
    }
    const plan = planOf(centres, radius, stepOver, opts);
    cache.set(key, plan);
    if (cache.size > CACHE) cache.delete(cache.keys().next().value as string);
    return plan;
}

const CACHE = 24;
const cache = new Map<string, AdaptivePlan | undefined>();

function planOf(
    centres: readonly Pt[][],
    radius: number,
    stepOver: number,
    opts: AdaptiveOptions,
): AdaptivePlan | undefined {
    const D = radius * 2;
    const entry = deepest(centres);
    if (!entry) return undefined;
    const helixR = Math.min(0.35 * D, entry.depth - 0.05);
    if (helixR < 0.1 * D) return undefined;
    const p = Planner.make(centres, radius, Math.min(stepOver, D * 0.5), opts);
    if (!p) return undefined;
    return p.plan({ x: entry.x, y: entry.y, r: helixR });
}

class Grid {
    constructor(
        readonly x0: number,
        readonly y0: number,
        readonly h: number,
        readonly nx: number,
        readonly ny: number,
    ) {}
    /** 1 where the cell's centre is inside the rings (even-odd). */
    raster(rings: readonly Pt[][]): Uint8Array {
        const out = new Uint8Array(this.nx * this.ny);
        const rows: number[][] = Array.from({ length: this.ny }, () => []);
        for (const r of rings)
            for (let i = 0; i < r.length; i++) {
                const a = r[i];
                const b = r[(i + 1) % r.length];
                if (a.y === b.y) continue;
                const lo = Math.min(a.y, b.y);
                const hi = Math.max(a.y, b.y);
                const j0 = Math.max(0, Math.ceil((lo - this.y0) / this.h));
                const j1 = Math.min(this.ny - 1, Math.ceil((hi - this.y0) / this.h) - 1);
                for (let j = j0; j <= j1; j++) {
                    const y = this.y0 + j * this.h;
                    if (y < lo || y >= hi) continue;
                    rows[j].push(a.x + ((y - a.y) * (b.x - a.x)) / (b.y - a.y));
                }
            }
        for (let j = 0; j < this.ny; j++) {
            const xs = rows[j].sort((p, q) => p - q);
            for (let k = 0; k + 1 < xs.length; k += 2) {
                const i0 = Math.max(0, Math.ceil((xs[k] - this.x0) / this.h));
                const i1 = Math.min(this.nx - 1, Math.floor((xs[k + 1] - this.x0) / this.h));
                if (i1 >= i0) out.fill(1, j * this.nx + i0, j * this.nx + i1 + 1);
            }
        }
        return out;
    }
}

class Planner {
    readonly cleared: Uint8Array;
    /** The material counted: the walks' (what they can reach), then the full reach for the walls. */
    mat: Uint8Array;
    /** Edge cells a walk could not get going from: not tried again. */
    readonly tried: Uint8Array;
    /** The cells marked cut, in order: a walk that comes to nothing is taken back. */
    readonly journal: number[] = [];
    /** Material not yet cut per block of BLOCK × BLOCK cells (the search for a start skips the rest). */
    readonly left: Int32Array;
    readonly bx: number;
    readonly r2: number;
    /** The step-over's strip over one step, in cells. */
    readonly target: number;
    /** The sign of a turn towards the material: clockwise (−) climbing. */
    readonly toward: number;
    steps = 0;
    readonly maxSteps: number;
    worst = 0;
    readonly ends = { overload: 0, idle: 0, limit: 0 };

    private constructor(
        readonly centres: readonly Pt[][],
        readonly g: Grid,
        readonly material: Uint8Array,
        readonly full: Uint8Array,
        readonly allowed: Uint8Array,
        readonly edges: Edges,
        readonly r: number,
        readonly w: number,
        readonly s: number,
        readonly climb: boolean,
    ) {
        const n = g.nx * g.ny;
        this.mat = material;
        this.cleared = new Uint8Array(n);
        this.tried = new Uint8Array(n);
        this.bx = Math.ceil(g.nx / BLOCK);
        this.left = new Int32Array(this.bx * Math.ceil(g.ny / BLOCK));
        let total = 0;
        for (let k = 0; k < n; k++)
            if (material[k] === 1) {
                this.left[this.blockOf(k)]++;
                total++;
            }
        this.r2 = r * r;
        this.target = (w * s) / (g.h * g.h);
        this.toward = climb ? -1 : 1;
        this.maxSteps = Math.max(10_000, Math.ceil((total / this.target) * 6));
    }

    static make(centres: readonly Pt[][], r: number, w: number, opts: AdaptiveOptions): Planner | undefined {
        const D = 2 * r;
        let h = opts.cell ?? Math.max(0.02, Math.min(0.1, D / 80));
        const s = opts.step ?? Math.max(0.15, Math.min(1, D / 12));
        // the raster round the material in reach (the centres grown by the radius)
        const reach = offsetRegion(centres, r);
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const ring of reach)
            for (const q of ring) {
                minX = Math.min(minX, q.x);
                minY = Math.min(minY, q.y);
                maxX = Math.max(maxX, q.x);
                maxY = Math.max(maxY, q.y);
            }
        if (!Number.isFinite(minX)) return undefined;
        while (((maxX - minX) / h + 3) * ((maxY - minY) / h + 3) > MAX_CELLS) h *= 1.25;
        const g = new Grid(
            minX - h,
            minY - h,
            h,
            Math.ceil((maxX - minX) / h) + 3,
            Math.ceil((maxY - minY) / h) + 3,
        );
        // a centre is allowed inside the area a hair in from its edge (the smoothing into arcs
        // may move it that much): cells wholly in — 2, wholly out — 0, the rest — 1 (tested exactly)
        const eps = h * 0.3;
        const allowed = g.raster(offsetRegion(centres, h * 0.75));
        const inner = g.raster(offsetRegion(centres, -eps - h * 0.75));
        for (let k = 0; k < allowed.length; k++) allowed[k] += inner[k];
        const edges = new Edges(offsetRegion(centres, -eps), g);
        // the material the walks see: what an allowed centre reaches; the full reach for the
        // walls' round, which runs on the area's very edge
        const material = g.raster(offsetRegion(centres, r - eps - h * 0.1));
        return new Planner(centres, g, material, g.raster(reach), allowed, edges, r, w, s, opts.climb);
    }

    blockOf(k: number): number {
        const j = Math.floor(k / this.g.nx);
        const i = k - j * this.g.nx;
        return Math.floor(j / BLOCK) * this.bx + Math.floor(i / BLOCK);
    }

    /**
     * Uncut material (cells) in the disc of radius `rr` at q, outside the cutter's disc at p
     * (undefined: none excluded); marked cut when `mark`.
     */
    count(q: Pt, p: Pt | undefined, mark = false, rr = this.r): number {
        const { g, mat: material, cleared } = this;
        const h = g.h;
        let n = 0;
        const rr2 = rr * rr;
        const j0 = Math.max(0, Math.ceil((q.y - rr - g.y0) / h));
        const j1 = Math.min(g.ny - 1, Math.floor((q.y + rr - g.y0) / h));
        for (let j = j0; j <= j1; j++) {
            const yc = g.y0 + j * h;
            const dq = rr2 - (yc - q.y) ** 2;
            if (dq < 0) continue;
            const sq = Math.sqrt(dq);
            const a = Math.max(0, Math.ceil((q.x - sq - g.x0) / h));
            const b = Math.min(g.nx - 1, Math.floor((q.x + sq - g.x0) / h));
            let c = 1;
            let d = 0;
            if (p !== undefined) {
                const dp = this.r2 - (yc - p.y) ** 2;
                if (dp >= 0) {
                    const sp = Math.sqrt(dp);
                    c = Math.ceil((p.x - sp - g.x0) / h);
                    d = Math.floor((p.x + sp - g.x0) / h);
                }
            }
            const row = j * g.nx;
            for (let i = a; i <= b; i++) {
                if (i >= c && i <= d) {
                    i = d;
                    continue;
                }
                const k = row + i;
                if (material[k] === 1 && cleared[k] === 0) {
                    n++;
                    if (mark) {
                        cleared[k] = 1;
                        this.journal.push(k);
                        this.left[this.blockOf(k)]--;
                    }
                }
            }
        }
        return n;
    }

    undo(to: number) {
        while (this.journal.length > to) {
            const k = this.journal.pop() as number;
            this.cleared[k] = 0;
            this.left[this.blockOf(k)]++;
        }
    }

    isAllowed(q: Pt): boolean {
        const { g } = this;
        const i = Math.round((q.x - g.x0) / g.h);
        const j = Math.round((q.y - g.y0) / g.h);
        if (i < 0 || j < 0 || i >= g.nx || j >= g.ny) return false;
        const a = this.allowed[j * g.nx + i];
        return a === 2 || (a === 1 && this.edges.inside(q));
    }

    /** The cutter going straight from a to b at depth touches no material left, inside the area. */
    clearWay(a: Pt, b: Pt): boolean {
        const len = Math.hypot(b.x - a.x, b.y - a.y);
        const n = Math.max(1, Math.ceil(len / Math.max(this.g.h * 2, this.r * 0.1)));
        let prev: Pt | undefined;
        for (let k = 0; k <= n; k++) {
            const q = { x: a.x + ((b.x - a.x) * k) / n, y: a.y + ((b.y - a.y) * k) / n };
            if (k > 0 && k < n && !this.isAllowed(q)) return false;
            // (past the first disc, only what each step adds)
            if (this.touches(q, prev)) return false;
            prev = q;
        }
        return true;
    }

    /**
     * The next step from p going `dir`: of the turns that keep the new material within the
     * strip, the one nearest straight on at the edge of the load (halved down to it); the
     * sharpest turn into the material when none reaches the strip. Undefined when every turn
     * would overload the cutter (or leave the area).
     */
    step(p: Pt, dir: Pt): { q: Pt; n: number } | undefined {
        const at = (deg: number) => {
            const q = turned(p, dir, ((deg * Math.PI) / 180) * this.toward, this.s);
            return { deg, q, n: this.isAllowed(q) ? this.count(q, p) : Infinity };
        };
        const ok = (t: { n: number }) => t.n <= this.target;
        // straight on within the load: turned into the material until it is not (the sharpest
        // turn if it never is); over it: turned away until it is (none — no step)
        const k0 = TURNS.indexOf(0);
        let lo = at(0);
        let hi: number | undefined;
        if (ok(lo)) {
            for (let k = k0 + 1; k < TURNS.length && hi === undefined; k++) {
                const t = at(TURNS[k]);
                if (ok(t)) lo = t;
                else hi = t.deg;
            }
            if (hi === undefined) return lo;
        } else {
            hi = 0;
            let found = false;
            for (let k = k0 - 1; k >= 0 && !found; k--) {
                const t = at(TURNS[k]);
                if (ok(t)) {
                    lo = t;
                    found = true;
                } else hi = t.deg;
            }
            if (!found) return undefined;
        }
        // halve between the last turn within the load and the first over it
        for (let i = 0; i < 5; i++) {
            const mid = at((lo.deg + hi) / 2);
            if (ok(mid)) lo = mid;
            else hi = mid.deg;
        }
        return lo;
    }

    /** One walk from `start` going `dir`, until the material runs out or it would overload. */
    walk(start: Pt, dir0: Pt): AdaptivePass | undefined {
        const pts: Pt[] = [start];
        const marks: number[] = [];
        const begin = this.journal.length;
        let p = start;
        let dir = dir0;
        let idle = 0;
        let removed = 0;
        let end: keyof Planner["ends"] = "limit";
        while (this.steps < this.maxSteps) {
            const st = this.step(p, dir);
            if (!st) {
                end = "overload";
                break;
            }
            if (st.n < this.target * 0.03) {
                if (++idle > IDLE) {
                    end = "idle";
                    break;
                }
            } else idle = 0;
            marks.push(this.journal.length);
            removed += this.count(st.q, p, true);
            this.worst = Math.max(this.worst, st.n / this.target);
            this.steps++;
            pts.push(st.q);
            dir = { x: (st.q.x - p.x) / this.s, y: (st.q.y - p.y) / this.s };
            p = st.q;
        }
        this.ends[end]++;
        // the idle steps at the end are not run (what little they marked taken back)
        for (; idle > 0 && pts.length > 1; idle--) {
            this.undo(marks.pop() as number);
            pts.pop();
        }
        // a walk that took next to nothing: none at all
        if (removed < this.target * 2 || pts.length < 2) {
            this.undo(begin);
            return undefined;
        }
        return { link: "lift", pts, feed: pts.slice(1).map(() => 1) };
    }

    /**
     * Where the next walk starts: a centre where the cutter touches no material, a hair off the
     * material left beside cleared ground, nearest to `at`; its way on along that edge with the
     * material on the climb side. `cell` — the edge cell it was found from.
     */
    nextStart(at: Pt): { p: Pt; dir: Pt; cell: number; also?: number } | undefined {
        const { g, material, cleared, tried } = this;
        const { nx, ny, h } = g;
        // the blocks with material left, nearest first; their edge cells taken in as the search
        // reaches them (the nearest edge cell is in a block no farther than it)
        const by = Math.ceil(ny / BLOCK);
        const span = BLOCK * h;
        const blocks: { b: number; d: number }[] = [];
        for (let bj = 0; bj < by; bj++)
            for (let bi = 0; bi < this.bx; bi++) {
                if (this.left[bj * this.bx + bi] <= 0) continue;
                const dx = Math.max(0, Math.abs(g.x0 + (bi + 0.5) * span - at.x) - span / 2);
                const dy = Math.max(0, Math.abs(g.y0 + (bj + 0.5) * span - at.y) - span / 2);
                blocks.push({ b: bj * this.bx + bi, d: Math.hypot(dx, dy) });
            }
        blocks.sort((a, b) => a.d - b.d);
        const edge: { k: number; d: number }[] = [];
        const take = (b: number) => {
            const bj = Math.floor(b / this.bx);
            const bi = b - bj * this.bx;
            const j1 = Math.min(ny - 1, (bj + 1) * BLOCK);
            const i1 = Math.min(nx - 1, (bi + 1) * BLOCK);
            for (let j = Math.max(1, bj * BLOCK); j < j1; j++)
                for (let i = Math.max(1, bi * BLOCK); i < i1; i++) {
                    const k = j * nx + i;
                    if (material[k] !== 1 || cleared[k] !== 0 || tried[k] === 1) continue;
                    if (cleared[k - 1] || cleared[k + 1] || cleared[k - nx] || cleared[k + nx])
                        edge.push({ k, d: Math.hypot(g.x0 + i * h - at.x, g.y0 + j * h - at.y) });
                }
        };
        const worth = this.target * 3;
        let next = 0;
        for (;;) {
            // (sorted farthest first: the nearest popped)
            let grew = false;
            while (next < blocks.length && (edge.length === 0 || blocks[next].d <= edge[edge.length - 1].d)) {
                take(blocks[next++].b);
                grew = true;
            }
            if (grew) edge.sort((a, b) => b.d - a.d);
            const e = edge.pop();
            if (!e) return undefined;
            if (tried[e.k] === 1) continue;
            // from the front's far end: the walk then takes all of it in one go
            const way = this.upstream(e.k);
            let found: ReturnType<Planner["startFrom"]>;
            const every = Math.max(1, Math.round(this.w / h));
            for (let i = way.length - 1; i >= 0 && !found; i -= i > every ? every : Math.max(1, i))
                found = this.startFrom(way[i], worth);
            // (a walk from there that comes to nothing gives up the edge cell it was found from too)
            if (found) found.also = e.k;
            if (found) return found;
            const ej = Math.floor(e.k / nx);
            this.giveUp(e.k - ej * nx, ej);
        }
    }

    /** Whether the cell is on the edge of the material left: uncut, beside cut ground. */
    private isEdge(k: number): boolean {
        const { material, cleared } = this;
        const nx = this.g.nx;
        if (material[k] !== 1 || cleared[k] !== 0) return false;
        return cleared[k - 1] === 1 || cleared[k + 1] === 1 || cleared[k - nx] === 1 || cleared[k + nx] === 1;
    }

    /** Towards the material from an edge cell: the middle of the uncut cells round it (unit). */
    private intoMaterial(k: number): Pt | undefined {
        const { g, material, cleared } = this;
        const { nx, ny } = g;
        const win = Math.max(3, Math.round(this.w / g.h));
        const ej = Math.floor(k / nx);
        const ei = k - ej * nx;
        let mx = 0;
        let my = 0;
        for (let dj = -win; dj <= win; dj++) {
            const j = ej + dj;
            if (j < 0 || j >= ny) continue;
            for (let di = -win; di <= win; di++) {
                const i = ei + di;
                if (i < 0 || i >= nx) continue;
                const c = j * nx + i;
                if (material[c] === 1 && cleared[c] === 0) {
                    mx += di;
                    my += dj;
                }
            }
        }
        const len = Math.hypot(mx, my);
        return len > 1e-9 ? { x: mx / len, y: my / len } : undefined;
    }

    /**
     * Back along the edge of the material from cell k, against the way a walk goes along it,
     * to where that edge begins (a wall, the end of the material) — at most a few hundred
     * millimetres, or round to where it started (a closed edge: anywhere will do).
     */
    private upstream(k: number): number[] {
        const { g } = this;
        const nx = g.nx;
        const way = [k];
        const m = this.intoMaterial(k);
        if (!m) return way;
        // a walk goes with the material on its right climbing: back is the other way
        let t = this.climb ? { x: m.y, y: -m.x } : { x: -m.y, y: m.x };
        const seen = new Set<number>([k]);
        let at = k;
        const max = Math.ceil(300 / g.h);
        for (let n = 0; n < max; n++) {
            // (a turn sharper than this: the edge goes on along a wall, another front)
            let best = -1;
            let bd = 0.38;
            for (let dj = -1; dj <= 1; dj++)
                for (let di = -1; di <= 1; di++) {
                    if (di === 0 && dj === 0) continue;
                    const c = at + dj * nx + di;
                    if (c < nx || c >= this.material.length - nx || seen.has(c) || !this.isEdge(c)) continue;
                    const d = (di * t.x + dj * t.y) / Math.hypot(di, dj);
                    if (d > bd) {
                        bd = d;
                        best = c;
                    }
                }
            if (best < 0) break;
            const bj = Math.floor(best / nx) - Math.floor(at / nx);
            const bi = best - at - bj * nx;
            const l = Math.hypot(bi, bj);
            const tx = t.x * 0.8 + (bi / l) * 0.2;
            const ty = t.y * 0.8 + (bj / l) * 0.2;
            const tl = Math.hypot(tx, ty);
            t = { x: tx / tl, y: ty / tl };
            seen.add(best);
            at = best;
            way.push(at);
        }
        return way;
    }

    private startFrom(k: number, worth: number) {
        const m = this.intoMaterial(k);
        if (!m) return undefined;
        const ej = Math.floor(k / this.g.nx);
        return this.startAt(k, k - ej * this.g.nx, ej, m.x, m.y, worth);
    }

    private startAt(
        k: number,
        ei: number,
        ej: number,
        ux: number,
        uy: number,
        worth: number,
    ): { p: Pt; dir: Pt; cell: number; also?: number } | undefined {
        const { g } = this;
        const ex = g.x0 + ei * g.h;
        const ey = g.y0 + ej * g.h;
        // the nearest place a radius off where the cutter is clear of the material: straight back
        // from it first, then turned up to 80° either way (against a wall, along it)
        const back = Math.atan2(-uy, -ux);
        for (const turn of [0, 20, -20, 40, -40, 60, -60, 80, -80]) {
            const a = back + (turn * Math.PI) / 180;
            for (let off = this.r + g.h * 1.5; off <= this.r + this.w; off += g.h * 2) {
                const p = { x: ex + Math.cos(a) * off, y: ey + Math.sin(a) * off };
                if (!this.isAllowed(p)) break;
                if (this.touches(p)) continue;
                // enough left within a step-over's reach to be worth a walk
                if (this.count(p, undefined, false, this.r + this.w * 2) < worth) return undefined;
                // along the edge: the material on the right climbing, on the left else
                const vx = -Math.cos(a);
                const vy = -Math.sin(a);
                const dir = this.climb ? { x: -vy, y: vx } : { x: vy, y: -vx };
                return { p, dir, cell: k };
            }
        }
        return undefined;
    }

    /** Whether the cutter at q touches material not yet cut (outside its disc at p, if given). */
    touches(q: Pt, p?: Pt): boolean {
        const { g, mat, cleared } = this;
        const h = g.h;
        const j0 = Math.max(0, Math.ceil((q.y - this.r - g.y0) / h));
        const j1 = Math.min(g.ny - 1, Math.floor((q.y + this.r - g.y0) / h));
        for (let j = j0; j <= j1; j++) {
            const dq = this.r2 - (g.y0 + j * h - q.y) ** 2;
            if (dq < 0) continue;
            const sq = Math.sqrt(dq);
            const row = j * g.nx;
            const b = Math.min(g.nx - 1, Math.floor((q.x + sq - g.x0) / h));
            let c = 1;
            let d = 0;
            if (p !== undefined) {
                const dp = this.r2 - (g.y0 + j * h - p.y) ** 2;
                if (dp >= 0) {
                    const sp = Math.sqrt(dp);
                    c = Math.ceil((p.x - sp - g.x0) / h);
                    d = Math.floor((p.x + sp - g.x0) / h);
                }
            }
            for (let i = Math.max(0, Math.ceil((q.x - sq - g.x0) / h)); i <= b; i++) {
                if (i >= c && i <= d) {
                    i = d;
                    continue;
                }
                if (mat[row + i] === 1 && cleared[row + i] === 0) return true;
            }
        }
        return false;
    }

    /** No start from round this edge cell again (nor its neighbours: the same place). */
    giveUp(ei: number, ej: number) {
        const { nx, ny } = this.g;
        const n = Math.max(1, Math.round((this.w * 0.5) / this.g.h));
        for (let j = Math.max(0, ej - n); j <= Math.min(ny - 1, ej + n); j++)
            for (let i = Math.max(0, ei - n); i <= Math.min(nx - 1, ei + n); i++) this.tried[j * nx + i] = 1;
    }

    /** The walls' round: an even allowance; slower where the walks left scallops against them. */
    walls(at: Pt): AdaptivePass[] | undefined {
        const out: AdaptivePass[] = [];
        const w = this.w;
        this.mat = this.full;
        for (const r of this.centres) {
            const hole = ringArea(r) < 0;
            // climbing: the material on the right — the outer ring anticlockwise, an island clockwise
            const ring = densified(oriented([...r], this.climb !== hole), this.s);
            if (ring.length < 3) continue;
            // start where the cutter has the least to plunge into
            let bi = 0;
            let bv = Infinity;
            for (let i = 0; i < ring.length; i += Math.max(1, Math.floor(ring.length / 64))) {
                const v =
                    this.count(ring[i], undefined) + Math.hypot(ring[i].x - at.x, ring[i].y - at.y) * 1e-6;
                if (v < bv) {
                    bv = v;
                    bi = i;
                }
            }
            const pts = [...ring.slice(bi), ...ring.slice(0, bi), ring[bi]];
            const cell = this.g.h * this.g.h;
            const first = this.count(pts[0], undefined, true) * cell;
            // standing at the start may not take more than a cut does
            if (first > w * this.s * OVERLOAD) return undefined;
            const feed: number[] = [];
            for (let i = 1; i < pts.length; i++) {
                const seg = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
                const area = this.count(pts[i], pts[i - 1], true) * cell;
                const load = seg > 1e-9 ? area / (w * Math.max(seg, this.s * 0.5)) : 0;
                if (load >= OVERLOAD) return undefined;
                this.worst = Math.max(this.worst, load);
                feed.push(load > 1 ? Math.max(MIN_FEED, 1 / load) : 1);
            }
            out.push({ link: "lift", pts, feed });
            at = pts.at(-1) ?? at;
        }
        return out;
    }

    /** The cutter along the segment a → b leaves material uncut by the whole plan in its way. */
    hopClear(a: Pt, b: Pt): boolean {
        const len = Math.hypot(b.x - a.x, b.y - a.y);
        const n = Math.max(1, Math.ceil(len / Math.max(this.g.h * 2, this.r * 0.2)));
        let prev: Pt | undefined;
        for (let k = 1; k < n; k++) {
            const q = { x: a.x + ((b.x - a.x) * k) / n, y: a.y + ((b.y - a.y) * k) / n };
            if (!this.isAllowed(q) || this.touches(q, prev)) return false;
            prev = q;
        }
        return true;
    }

    plan(entry: { x: number; y: number; r: number }): AdaptivePlan | undefined {
        const { g } = this;
        let total = 0;
        for (let k = 0; k < this.full.length; k++) total += this.full[k];
        if (total === 0) return undefined;
        // the helix clears a disc of its radius plus the cutter's
        this.count(entry, undefined, true, entry.r + this.r);
        const passes: AdaptivePass[] = [];
        const s0 = { x: entry.x + entry.r, y: entry.y };
        // first walk: from the helix's circle, round it (anticlockwise climbing: the material
        // outside on the right)
        const first = this.walk(s0, { x: 0, y: this.climb ? 1 : -1 });
        let at = s0;
        if (first) {
            first.link = "down";
            passes.push(first);
            at = first.pts.at(-1) ?? at;
        }
        // then from wherever cleared ground meets material, nearest first
        while (this.steps < this.maxSteps) {
            const next = this.nextStart(at);
            if (!next) break;
            const mark = this.journal.length;
            const down = this.clearWay(at, next.p);
            const pass = this.walk(next.p, next.dir);
            if (!pass) {
                // could not get going there: not tried from that place again
                this.undo(mark);
                for (const c of [next.cell, next.also ?? next.cell]) {
                    const ej = Math.floor(c / g.nx);
                    this.giveUp(c - ej * g.nx, ej);
                }
                continue;
            }
            pass.link = down ? "down" : "lift";
            passes.push(pass);
            at = pass.pts.at(-1) ?? at;
        }
        if (this.steps >= this.maxSteps) return undefined;
        const walls = this.walls(at);
        if (!walls) return undefined;
        for (const w of walls) {
            w.link = this.clearWay(at, w.pts[0]) ? "down" : "lift";
            passes.push(w);
            at = w.pts.at(-1) ?? at;
        }
        let left = 0;
        for (let k = 0; k < this.full.length; k++) if (this.full[k] === 1 && this.cleared[k] === 0) left++;
        if (left > total * REST) return undefined;
        // a lift whose way stays over the area, clear of anything the plan leaves: a hop
        let from: Pt = { x: entry.x + entry.r, y: entry.y };
        for (const pass of passes) {
            if (pass.link === "lift" && this.hopClear(from, pass.pts[0])) pass.link = "hop";
            from = pass.pts.at(-1) ?? from;
        }
        const smooth = passes.map((pass, i) =>
            i < passes.length - walls.length ? smoothed(pass, g.h) : pass,
        );
        const cell = g.h * g.h;
        return {
            entry,
            passes: smooth,
            rest: left * cell,
            total: total * cell,
            worstLoad: this.worst,
            ends: this.ends,
        };
    }
}

/** Whether a point is in a region (even-odd), exactly: the edges crossing each raster row's band. */
class Edges {
    private readonly bands: number[][];
    private readonly e: Float64Array;
    constructor(
        rings: readonly Pt[][],
        readonly g: Grid,
    ) {
        this.bands = Array.from({ length: g.ny }, () => []);
        const e: number[] = [];
        for (const r of rings)
            for (let i = 0; i < r.length; i++) {
                const a = r[i];
                const b = r[(i + 1) % r.length];
                if (a.y === b.y) continue;
                const id = e.length / 4;
                e.push(a.x, a.y, b.x, b.y);
                const j0 = Math.max(0, Math.round((Math.min(a.y, b.y) - g.y0) / g.h));
                const j1 = Math.min(g.ny - 1, Math.round((Math.max(a.y, b.y) - g.y0) / g.h));
                for (let j = j0; j <= j1; j++) this.bands[j].push(id);
            }
        this.e = Float64Array.from(e);
    }
    inside(q: Pt): boolean {
        const j = Math.round((q.y - this.g.y0) / this.g.h);
        if (j < 0 || j >= this.bands.length) return false;
        const e = this.e;
        let c = false;
        for (const id of this.bands[j]) {
            const ay = e[id * 4 + 1];
            const by = e[id * 4 + 3];
            if (ay > q.y === by > q.y) continue;
            const ax = e[id * 4];
            const bx = e[id * 4 + 2];
            if (ax + ((q.y - ay) * (bx - ax)) / (by - ay) > q.x) c = !c;
        }
        return c;
    }
}

/** The point of the area farthest inside it, and how far (by shrinking it until it is gone). */
function deepest(area: readonly Pt[][]): { x: number; y: number; depth: number } | undefined {
    let lo = 0;
    let hi = 1;
    while (offsetRegion(area, -hi).length > 0 && hi < 1e4) {
        lo = hi;
        hi *= 2;
    }
    for (let k = 0; k < 24; k++) {
        const mid = (lo + hi) / 2;
        if (offsetRegion(area, -mid).length > 0) lo = mid;
        else hi = mid;
    }
    const core = offsetRegion(area, -lo * 0.98).filter((r) => ringArea(r) > 0);
    if (core.length === 0) return undefined;
    const ring = core.reduce((a, b) => (ringArea(b) > ringArea(a) ? b : a));
    const x = ring.reduce((s, p) => s + p.x, 0) / ring.length;
    const y = ring.reduce((s, p) => s + p.y, 0) / ring.length;
    return { x, y, depth: lo };
}

function turned(p: Pt, dir: Pt, angle: number, step: number): Pt {
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    return { x: p.x + (dir.x * c - dir.y * s) * step, y: p.y + (dir.x * s + dir.y * c) * step };
}

function densified(ring: Pt[], step: number): Pt[] {
    const out: Pt[] = [];
    for (let i = 0; i < ring.length; i++) {
        const a = ring[i];
        const b = ring[(i + 1) % ring.length];
        const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / step));
        for (let k = 0; k < n; k++)
            out.push({ x: a.x + ((b.x - a.x) * k) / n, y: a.y + ((b.y - a.y) * k) / n });
    }
    return out;
}

/**
 * A walk's steps as arcs where they lie on one within a quarter of a raster cell, the arcs
 * written point by point closely enough (a sagitta of 2 µm) for the G-code to find them again
 * as G2/G3; all its cuts are at full feed.
 */
function smoothed(pass: AdaptivePass, h: number): AdaptivePass {
    const z = (p: Pt) => ({ x: p.x, y: p.y, z: 0 });
    const pieces = fitArcs(z(pass.pts[0]), pass.pts.slice(1).map(z), Math.min(0.02, h * 0.25), 3);
    const pts: Pt[] = [pass.pts[0]];
    let from = pass.pts[0];
    for (const q of pieces) {
        if (q.kind === "arc") {
            const rr = Math.hypot(from.x - q.cx, from.y - q.cy);
            const a0 = Math.atan2(from.y - q.cy, from.x - q.cx);
            let da = Math.atan2(q.to.y - q.cy, q.to.x - q.cx) - a0;
            if (q.clockwise && da > 0) da -= 2 * Math.PI;
            if (!q.clockwise && da < 0) da += 2 * Math.PI;
            const chord = Math.max(0.02, Math.sqrt(8 * rr * 0.002));
            const n = Math.max(1, Math.ceil((Math.abs(da) * rr) / chord));
            for (let k = 1; k < n; k++) {
                const a = a0 + (da * k) / n;
                pts.push({ x: q.cx + rr * Math.cos(a), y: q.cy + rr * Math.sin(a) });
            }
        }
        pts.push({ x: q.to.x, y: q.to.y });
        from = q.to;
    }
    return { link: pass.link, pts, feed: pts.slice(1).map(() => 1) };
}
