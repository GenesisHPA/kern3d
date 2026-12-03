// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.
//
// Algorithm after QymCAD (QymIs Tech, AGPL-3.0), crates/qymcad-meshfit (regions/split.rs).

import { dot, type Vec3 } from "../mesh";
import type { Primitive } from "../primitive";
import { Grower, type Kind, kindOf, MERGE_FROM, NONE } from "./grower";
import type { FitMesh, FitTolerance } from "./prep";
import { coaxial } from "./turning";

/**
 * A MESH SPLIT INTO REGIONS, each lying on one surface: a plane, a cylinder, a cone, a sphere or a
 * torus — or, where tiles of many bends make a smooth wall, a free form.
 *
 * By the angle between triangles alone it cannot be done: on a bar with every edge rounded the
 * angle across the border of two faces was 0.12–6.5° while inside a rounding it reached 14.3° — the
 * faces meet tangent, and any threshold that keeps a rounding whole glues the bar into one region.
 * So a region is grown together with its surface: from the largest triangles first, a seed is
 * given a plane, cylinders, cones and spheres in turn, each grows over the neighbours whose corners
 * lie on it, and the one covering the most area (a more involved one by half as much again) is
 * kept. Then neighbours whose union lies on one surface are joined — a torus comes together from
 * its bands — what lies on a larger neighbour's surface joins it, bands about a found axis join
 * as cones, and every region is cut into its connected pieces.
 */

export interface Region {
    tris: number[];
    /** The surface the region lies on; `{ kind: "free" }` a smooth free form; undefined none. */
    surface: Primitive | undefined;
}

/** How much more area a more involved surface must cover than a simpler one to be taken instead. */
const SIMPLER_WINS = 1.5;
/** Under how many triangles a piece fallen off its region is a crumb. */
const CRUMB = 6;
/** How many triangles a plane may have and still be a tile of a free form. */
const TILE_UP_TO = 40;
/** How many typical triangles' area a plane may cover and still be a tile of a free form. */
const SMALL_PLANE = 20;
/** How few tiles make a free form. */
const TILES_FROM = 6;
/** How many ways of bending the tiles of a free form show at the least. */
const BENDS_FROM = 3;

/** `regions` yielding between seeds (a chance to repaint and hear «Отмена», nothing more). */
export function* regionSteps(fm: FitMesh, tol: FitTolerance): Generator<void, Region[]> {
    const g = new Grower(fm, tol);
    const n = g.count;
    const order: number[] = [];
    for (let t = 0; t < n; t++) if (!g.isSliver(t)) order.push(t);
    order.sort((a, b) => g.area(b) - g.area(a) || a - b);
    const owner = new Int32Array(n).fill(NONE);
    const out: Region[] = [];
    let sinceYield = 0;
    for (const seed of order) {
        if (owner[seed] !== NONE) continue;
        if (++sinceYield >= 16) {
            sinceYield = 0;
            yield;
        }
        const best = bestFrom(g, seed, owner);
        const r = out.length;
        if (best === undefined) {
            owner[seed] = r;
            out.push({ tris: [seed], surface: undefined });
            continue;
        }
        for (const t of best.tris) owner[t] = r;
        out.push({ tris: best.tris, surface: best.surface });
    }
    yield;
    merge(g, out, owner);
    absorb(g, out, owner);
    straighten(g, out);
    yield;
    coaxial(g, out, owner);
    // the pieces turned about one axis are joined by a fit of their union, not by the axis they were
    // turned about: that is some one region's, and the radii it gave them differed by more than the
    // tolerance
    merge(g, out, owner);
    absorb(g, out, owner);
    yield;
    placeSlivers(g, out, owner);
    freeForm(g, out, owner);
    return apart(
        g,
        out.filter((r) => r.tris.length > 0),
    );
}

/** Split the mesh into regions; every triangle ends in exactly one. */
export function regionsOf(fm: FitMesh, tol: FitTolerance): Region[] {
    const steps = regionSteps(fm, tol);
    for (;;) {
        const next = steps.next();
        if (next.done === true) return next.value;
    }
}

/** The widest region a seed grows: each kind's widest, a more involved kind only by half as much again. */
function bestFrom(
    g: Grower,
    seed: number,
    owner: Int32Array,
): { tris: number[]; surface: Primitive } | undefined {
    let best: { covered: number; tris: number[]; surface: Primitive } | undefined;
    for (const kind of ["plane", "cylinder", "cone", "sphere"] as Kind[]) {
        let widest: typeof best;
        for (const s of g.guesses(seed, kind, owner)) {
            const grown = g.grow(seed, s, kind, owner);
            if (grown === undefined || !shown(g, grown.tris, kind)) continue;
            const covered = grown.tris.reduce((a, t) => a + g.area(t), 0);
            if (widest === undefined || covered > widest.covered * (1 + 1e-9))
                widest = { covered, tris: grown.tris, surface: grown.surface };
        }
        // a plane face of two triangles has four corners, and a big cylinder through them and the
        // tangent strips beside it covered 3 % more than the face and took it
        if (widest !== undefined && (best === undefined || widest.covered > best.covered * SIMPLER_WINS))
            best = widest;
    }
    return best;
}

/** How many numbers pin each kind of surface down. */
const PARAMETERS: Record<Kind, number> = { plane: 3, cylinder: 5, cone: 6, sphere: 4, torus: 7 };

/**
 * Whether the corners of a grown region show its surface: more of them than the numbers the
 * surface has. Any four corners lie on some cylinder, any five on some cone: a pair of triangles of
 * an organic patch "fitted" a cylinder exactly, covered more than the seed's plane alone, and a
 * 4 700-triangle part came apart into 480 such "cylinders" of two to five triangles.
 */
function shown(g: Grower, tris: readonly number[], kind: Kind): boolean {
    return kind === "plane" || g.cornersOf(tris).length > PARAMETERS[kind];
}

/** Regions of triangles that share sides with region `r`'s, across edges that are not sharp. */
function neighboursOf(g: Grower, out: Region[], owner: Int32Array, r: number, acrossSharp = false): number[] {
    const near: number[] = [];
    for (const t of out[r].tris) {
        for (let k = 0; k < 3; k++) {
            const u = g.neighbour(t, k);
            if (u < 0 || (!acrossSharp && g.sharp(t, u))) continue;
            const b = owner[u];
            if (b !== r && b !== NONE && !near.includes(b)) near.push(b);
        }
    }
    return near;
}

/** Move all of region `b`'s triangles into region `a` (on surface `s`, or `a`'s own). */
function join(out: Region[], owner: Int32Array, a: number, b: number, s?: Primitive): void {
    for (const t of out[b].tris) owner[t] = a;
    out[a].tris.push(...out[b].tris);
    out[b].tris = [];
    out[b].surface = undefined;
    if (s !== undefined) out[a].surface = s;
}

const isCurved = (s: Primitive | undefined) =>
    s !== undefined &&
    (s.kind === "cylinder" || s.kind === "sphere" || s.kind === "cone" || s.kind === "torus");

/**
 * Whether two surfaces bend alike: the radii of two bands of one torus — a cylinder's and a
 * sphere's — differ by a hundredth, those of an organic mesh's neighbours by anything. A cone bends
 * along its length, so it is always tried.
 */
function alike(a: Primitive | undefined, b: Primitive | undefined): boolean {
    const bend = (s: Primitive | undefined) =>
        s?.kind === "cylinder" || s?.kind === "sphere" ? s.radius : s?.kind === "torus" ? s.minor : undefined;
    const [x, y] = [bend(a), bend(b)];
    return x === undefined || y === undefined || Math.max(x, y) <= 1.25 * Math.min(x, y);
}

/**
 * A BAND IS STRAIGHT BEFORE IT IS CURVED. Two coaxial circles always lie on one sphere, so a band of
 * triangles running rim to rim — a frustum's side, a chamfer on a round rim — fits a sphere as
 * exactly as its cone, and the seeds, a few triangles wide, cannot tell the cone's axis: the
 * sphere takes the band. Grown whole, the band shows its axis; where a cone or a cylinder holds
 * every triangle of a sphere or torus region, it takes that surface (nothing in the corners shows
 * a bend). `coaxial` does the same about the axes of cylinders already found.
 */
function straighten(g: Grower, out: Region[]): void {
    for (const r of out) {
        const kind = r.surface?.kind;
        if ((kind !== "sphere" && kind !== "torus") || r.tris.length < 3) continue;
        const sample = g.sample(r.tris);
        for (const k of ["cylinder", "cone"] as Kind[]) {
            const s = g.fitSample(sample, k);
            if (s === undefined || !r.tris.every((t) => g.fits(t, s))) continue;
            r.surface = s;
            break;
        }
    }
}

/**
 * REGIONS THAT LIE ON ONE SURFACE TOGETHER BECOME ONE. A seed sees a few rings around it, and on a
 * torus that is a narrow band: the seeds grew bands of cylinders and spheres and not one torus. So
 * curved neighbours are joined while their union fits one surface — the kind of either, a cone or a
 * torus — with every triangle on it; the widest first, and after the first pass only pairs one of
 * which changed.
 */
export function merge(g: Grower, out: Region[], owner: Int32Array): void {
    const curved = (r: Region) => r.tris.length >= MERGE_FROM && isCurved(r.surface);
    let changed: Set<number> | undefined;
    for (;;) {
        const now = new Set<number>();
        const order = out
            .map((_, r) => r)
            .filter((r) => curved(out[r]))
            .sort((a, b) => out[b].tris.length - out[a].tris.length);
        for (const a of order) {
            const tried = new Set<number>();
            more: for (;;) {
                if (!curved(out[a])) break;
                const near = neighboursOf(g, out, owner, a).filter(
                    (b) =>
                        (changed === undefined || changed.has(a) || changed.has(b)) &&
                        !tried.has(b) &&
                        curved(out[b]) &&
                        alike(out[a].surface, out[b].surface),
                );
                for (const b of near) {
                    tried.add(b);
                    // the cheap way first: a neighbour on the surface found already joins as it is
                    const sa = out[a].surface!;
                    if (out[b].tris.every((t) => g.fits(t, sa))) {
                        join(out, owner, a, b);
                        now.add(a);
                        continue more;
                    }
                    const s = unionSurface(g, out[a], out[b]);
                    if (s === undefined) continue;
                    join(out, owner, a, b, s);
                    now.add(a);
                    continue more;
                }
                break;
            }
        }
        if (now.size === 0) break;
        changed = now;
    }
}

/** The surface — of either region's kind, a cone or a torus — every triangle of both lies on. */
function unionSurface(g: Grower, a: Region, b: Region): Primitive | undefined {
    const union = [...a.tris, ...b.tris];
    const kinds: Kind[] = [];
    for (const k of [kindOf(a.surface!), kindOf(b.surface!), "cone", "torus"] as Kind[])
        if (!kinds.includes(k)) kinds.push(k);
    const sample = g.sample(union);
    for (const k of kinds) {
        const s = g.fitSample(sample, k);
        if (s !== undefined && union.every((t) => g.fits(t, s))) return s;
    }
    return undefined;
}

/**
 * A REGION LYING WHOLLY ON A LARGER NEIGHBOUR'S SURFACE joins it, the smallest first, until nothing
 * more joins (a ring of single triangles along a cone's base touched only regions of three, which
 * joined the cone after the singles had been looked at). A triangle whose normal the tolerance can
 * turn past the angle is judged by its corners alone.
 */
export function absorb(g: Grower, out: Region[], owner: Int32Array): void {
    while (absorbOnce(g, out, owner));
}

function absorbOnce(g: Grower, out: Region[], owner: Int32Array): boolean {
    let joined = false;
    const order = out
        .map((_, r) => r)
        .filter((r) => out[r].tris.length > 0)
        .sort((a, b) => out[a].tris.length - out[b].tris.length);
    const lies = (t: number, s: Primitive) => g.fits(t, s) || (g.cornersOn(t, s) && !g.normalTrusted(t));
    for (const r of order) {
        const tris = out[r].tris;
        if (tris.length === 0) continue;
        const near = neighboursOf(g, out, owner, r, true)
            .filter((h) => out[h].tris.length > tris.length)
            .sort((a, b) => a - b);
        const home = near.find((h) => {
            const s = out[h].surface;
            return s !== undefined && tris.every((t) => lies(t, s));
        });
        if (home === undefined) continue;
        join(out, owner, home, r);
        joined = true;
    }
    return joined;
}

/**
 * A SLIVER HAS NO NORMAL TO AGREE WITH: it joins a neighbouring region whose surface its corners lie
 * on, or stands alone, unrecognised.
 */
function placeSlivers(g: Grower, out: Region[], owner: Int32Array): void {
    for (let s = 0; s < g.count; s++) {
        if (!g.isSliver(s) || owner[s] !== NONE) continue;
        let home = -1;
        for (let k = 0; k < 3 && home < 0; k++) {
            const u = g.neighbour(s, k);
            if (u < 0 || owner[u] === NONE) continue;
            const surface = out[owner[u]].surface;
            if (surface !== undefined && g.cornersOn(s, surface)) home = owner[u];
        }
        if (home >= 0) {
            owner[s] = home;
            out[home].tris.push(s);
        } else {
            owner[s] = out.length;
            out.push({ tris: [s], surface: undefined });
        }
    }
}

/** Union-find roots. */
function root(up: number[], x: number): number {
    while (up[x] !== x) {
        up[x] = up[up[x]];
        x = up[x];
    }
    return x;
}

/**
 * A FREE FORM IS ONE REGION, NOT A MOSAIC. A smooth wall no plane, cylinder, cone, sphere or torus
 * is — a loft, a styled cover — splits into tiles each within the tolerance of a surface of its own
 * (a loft through three squares: 178 regions for its six faces). The tiles — curved regions and
 * small planes joined across edges that are not sharp — become one free form where they are many,
 * bend at least three ways (a radius over 1.25 times another's) or are mostly single facets no
 * surface took, all face one side, and no single surface takes them whole. A rounded bar stays itself: its roundings and corner spheres bend alike.
 */
function freeForm(g: Grower, out: Region[], owner: Int32Array): void {
    // A PLANE IS A TILE WHERE IT IS SMALL: few triangles, and little area against the mesh's typical
    // triangle — a real face of two big triangles, tangent to a rounding, put the whole smooth wall
    // round it out of the reckoning (its triangles faced every way)
    const areas = Array.from({ length: g.count }, (_, t) => g.area(t)).sort((a, b) => a - b);
    const typical = areas[Math.floor(areas.length / 2)] ?? 0;
    const areaOf = (r: Region) => r.tris.reduce((a, t) => a + g.area(t), 0);
    const tile = (r: Region) =>
        r.surface !== undefined &&
        r.tris.length > 0 &&
        (r.surface.kind === "plane"
            ? r.tris.length <= TILE_UP_TO && areaOf(r) <= SMALL_PLANE * typical
            : r.surface.kind !== "free");
    // a plane of one or two triangles amid a smooth wall is a facet no surface took
    const facet = (r: Region) => r.surface?.kind === "plane" && r.tris.length <= 2;
    const up = out.map((_, i) => i);
    out.forEach((r, i) => {
        if (!tile(r)) return;
        for (const o of neighboursOf(g, out, owner, i)) if (tile(out[o])) up[root(up, i)] = root(up, o);
    });
    const groups = new Map<number, number[]>();
    out.forEach((r, i) => {
        if (!tile(r)) return;
        const k = root(up, i);
        const list = groups.get(k);
        if (list === undefined) groups.set(k, [i]);
        else list.push(i);
    });
    for (const members of groups.values()) {
        if (members.length < TILES_FROM) continue;
        const tris = members.flatMap((r) => out[r].tris);
        const facets = members.filter((r) => facet(out[r])).reduce((a, r) => a + out[r].tris.length, 0);
        if (bendWays(members.map((r) => out[r].surface!)) < BENDS_FROM && 2 * facets < tris.length) continue;
        const sum = [0, 0, 0];
        for (const t of tris) {
            const n = g.normal(t);
            for (let k = 0; k < 3; k++) sum[k] += n[k] * g.area(t);
        }
        const len = Math.hypot(sum[0], sum[1], sum[2]);
        if (!(len > 1e-12)) continue;
        const m: Vec3 = [sum[0] / len, sum[1] / len, sum[2] / len];
        if (tris.some((t) => !g.isSliver(t) && dot(g.normal(t), m) <= 0)) continue;
        const sample = g.sample(tris);
        const whole = (["plane", "cylinder", "cone", "sphere", "torus"] as Kind[]).some((k) => {
            const s = g.fitSample(sample, k);
            return s !== undefined && tris.every((t) => g.fits(t, s));
        });
        if (whole) continue;
        const keep = members[0];
        for (const r of members.slice(1)) join(out, owner, keep, r);
        out[keep].surface = { kind: "free" };
    }
}

/** How many ways the surfaces bend: radii within 1.25 times of one another are one way. */
function bendWays(surfaces: readonly Primitive[]): number {
    const bends = surfaces
        .map((s) =>
            s.kind === "cylinder" || s.kind === "sphere"
                ? s.radius
                : s.kind === "torus"
                  ? s.minor
                  : s.kind === "cone"
                    ? 1 / Math.max(Math.abs(Math.tan(s.angle)), 1e-9)
                    : undefined,
        )
        .filter((x): x is number => x !== undefined)
        .sort((a, b) => a - b);
    let ways = bends.length > 0 ? 1 : 0;
    for (let i = 1; i < bends.length; i++) if (bends[i] > 1.25 * bends[i - 1]) ways++;
    return ways;
}

/**
 * EVERY REGION IN ONE PIECE: a region whose triangles fall apart — one cylinder's pieces either
 * side of a slot — becomes one region per piece on the same surface (a face has one outer loop).
 * A CRUMB fallen off — under `CRUMB` triangles, not its region's largest piece or closed round by
 * one piece — joins the piece beside it sharing most of its sides, where that one's surface holds
 * its corners.
 */
export function apart(g: Grower, out: Region[]): Region[] {
    const n = g.count;
    const regionOf = new Int32Array(n).fill(-1);
    out.forEach((r, i) => {
        for (const t of r.tris) regionOf[t] = i;
    });
    const seen = new Uint8Array(n);
    const pieces: Region[] = [];
    const largest: boolean[] = [];
    out.forEach((region, r) => {
        const first = pieces.length;
        for (const s of region.tris) {
            if (seen[s]) continue;
            seen[s] = 1;
            const piece = [s];
            for (let i = 0; i < piece.length; i++) {
                for (let k = 0; k < 3; k++) {
                    const u = g.neighbour(piece[i], k);
                    if (u >= 0 && regionOf[u] === r && !seen[u]) {
                        seen[u] = 1;
                        piece.push(u);
                    }
                }
            }
            pieces.push({ tris: piece, surface: region.surface });
            largest.push(false);
        }
        let big = -1;
        for (let k = first; k < pieces.length; k++)
            if (big < 0 || pieces[k].tris.length > pieces[big].tris.length) big = k;
        if (big >= 0) largest[big] = true;
    });
    const pieceOf = new Int32Array(n).fill(-1);
    pieces.forEach((p, k) => {
        for (const t of p.tris) pieceOf[t] = k;
    });
    for (let k = 0; k < pieces.length; k++) {
        if (pieces[k].tris.length >= CRUMB) continue;
        const sides = new Map<number, number>();
        for (const t of pieces[k].tris)
            for (let j = 0; j < 3; j++) {
                const u = g.neighbour(t, j);
                if (u >= 0 && pieceOf[u] !== k && pieceOf[u] >= 0)
                    sides.set(pieceOf[u], (sides.get(pieceOf[u]) ?? 0) + 1);
            }
        // a whole region of a few triangles stays itself, unless one piece closes round it
        if (largest[k] && sides.size !== 1) continue;
        const by = [...sides].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
        const home = by.find(([h]) => {
            const s = pieces[h].surface;
            return s !== undefined && s.kind !== "free" && pieces[k].tris.every((t) => g.cornersOn(t, s));
        });
        if (home === undefined) continue;
        for (const t of pieces[k].tris) pieceOf[t] = home[0];
        pieces[home[0]].tris.push(...pieces[k].tris);
        pieces[k].tris = [];
    }
    return pieces.filter((p) => p.tris.length > 0);
}
