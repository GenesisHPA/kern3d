// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.
//
// Algorithm after QymCAD (QymIs Tech, AGPL-3.0), crates/qymcad-meshfit (regions/fits.rs).

import { cross, dot, sub, type Vec3 } from "../mesh";
import { basis, jacobiEigen, type Primitive, primitiveDistance, solve } from "../primitive";
import { symmetricEigen } from "../regions";

/**
 * THE FITS OF SURFACES to the corners of a set of triangles: planes, cylinders, spheres, cones and
 * tori, and their refinement by Gauss–Newton with a Marquardt damping on derivatives written out by
 * hand. The corners of a CAD mesh lie on the surface, so the minimum is the exact surface; a first
 * guess from the triangles' normals is off by the tessellation's own sag.
 */

export type Surface = Exclude<Primitive, { kind: "free" }>;

/** How far `v` lies from the surface, mm; nothing lies on a free form by being near it. */
export function surfaceDistance(s: Primitive, v: Vec3): number {
    return s.kind === "free" ? Number.POSITIVE_INFINITY : Math.abs(primitiveDistance(s, v));
}

/** The unit normal of `s` at the point nearest `v`; undefined on an axis, at a centre, on a free form. */
export function normalAt(s: Primitive, v: Vec3): Vec3 | undefined {
    let n: Vec3;
    switch (s.kind) {
        case "plane":
            return s.normal;
        case "cylinder": {
            const d = sub(v, s.point);
            const h = dot(d, s.axis);
            n = [d[0] - h * s.axis[0], d[1] - h * s.axis[1], d[2] - h * s.axis[2]];
            break;
        }
        case "sphere":
            n = sub(v, s.center);
            break;
        case "cone": {
            const out = radial(sub(v, s.apex), s.axis);
            if (out === undefined) return undefined;
            const [c, si] = [Math.cos(s.angle), Math.sin(s.angle)];
            n = [out[0] * c - s.axis[0] * si, out[1] * c - s.axis[1] * si, out[2] * c - s.axis[2] * si];
            break;
        }
        case "torus": {
            const d = sub(v, s.center);
            const out = radial(d, s.axis);
            if (out === undefined) return undefined;
            n = [d[0] - out[0] * s.major, d[1] - out[1] * s.major, d[2] - out[2] * s.major];
            break;
        }
        case "free":
            return undefined;
    }
    const l = Math.hypot(n[0], n[1], n[2]);
    return l > 1e-12 ? [n[0] / l, n[1] / l, n[2] / l] : undefined;
}

/** The unit direction of `d` across the axis `a`, undefined on the axis. */
function radial(d: Vec3, a: Vec3): Vec3 | undefined {
    const h = dot(d, a);
    const e: Vec3 = [d[0] - h * a[0], d[1] - h * a[1], d[2] - h * a[2]];
    const l = Math.hypot(e[0], e[1], e[2]);
    return l > 1e-12 ? [e[0] / l, e[1] / l, e[2] / l] : undefined;
}

export function mean(pts: readonly Vec3[]): Vec3 {
    const m = [0, 0, 0];
    for (const p of pts) for (let k = 0; k < 3; k++) m[k] += p[k];
    const n = Math.max(pts.length, 1);
    return [m[0] / n, m[1] / n, m[2] / n];
}

/** The least-squares plane through the corners. */
export function fitPlane(pts: readonly Vec3[]): Surface | undefined {
    if (pts.length < 3) return undefined;
    const c = mean(pts);
    const m = [
        [0, 0, 0],
        [0, 0, 0],
        [0, 0, 0],
    ];
    for (const p of pts) {
        const d = sub(p, c);
        for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) m[i][j] += d[i] * d[j];
    }
    const normal = symmetricEigen(m).vectors[0];
    return { kind: "plane", normal, d: dot(normal, c) };
}

/** The cylinder about a given axis direction: the circle fitted to the corners dropped across it. */
export function circleAbout(pts: readonly Vec3[], axis: Vec3): Surface | undefined {
    if (pts.length < 3) return undefined;
    const [u, w] = basis(axis);
    const c = mean(pts);
    const ata = [
        [0, 0, 0],
        [0, 0, 0],
        [0, 0, 0],
    ];
    const atb = [0, 0, 0];
    for (const p of pts) {
        const d = sub(p, c);
        const row = [dot(d, u), dot(d, w), 1];
        const rhs = -(row[0] * row[0] + row[1] * row[1]);
        for (let i = 0; i < 3; i++) {
            atb[i] += row[i] * rhs;
            for (let j = 0; j < 3; j++) ata[i][j] += row[i] * row[j];
        }
    }
    const sol = solve(ata, atb);
    if (sol === undefined) return undefined;
    const [cx, cy] = [-sol[0] / 2, -sol[1] / 2];
    const r2 = cx * cx + cy * cy - sol[2];
    if (!(r2 > 0) || !Number.isFinite(r2)) return undefined;
    const point: Vec3 = [
        c[0] + u[0] * cx + w[0] * cy,
        c[1] + u[1] * cx + w[1] * cy,
        c[2] + u[2] * cx + w[2] * cy,
    ];
    return { kind: "cylinder", point, axis, radius: Math.sqrt(r2) };
}

/**
 * A cylinder: the axis the direction every normal is square to (the least eigenvector of the
 * normals' scatter), the circle fitted to the corners dropped across it — THEN THE AXIS REFINED ON
 * THE CORNERS. A long strip whose top corner sits at another angle than its foot (a wall under a
 * slanted cut) tilts its normal, and over a tall strip that tilt moves the dropped corners as far as
 * the arc's own sag: the wall of a cylinder under an off-axis sphere came in 70 cylinders.
 */
export function fitCylinder(
    pts: readonly Vec3[],
    normals: readonly Vec3[],
    accept: number,
): Surface | undefined {
    if (pts.length < 3 || normals.length < 2) return undefined;
    const m = [
        [0, 0, 0],
        [0, 0, 0],
        [0, 0, 0],
    ];
    for (const n of normals) for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) m[i][j] += n[i] * n[j];
    const { values, vectors } = symmetricEigen(m);
    if (values[1] < 1e-9 * values[2]) return undefined; // the normals span no plane: a flat patch
    const first = circleAbout(pts, vectors[0]);
    if (first === undefined || first.kind !== "cylinder" || pts.length < 6) return first;
    const turn = makeTurn(first.axis);
    const c0 = first.point;
    const miss: Miss = (q, v) => cylinderMiss(turn, c0, q, v);
    const q = [0, 0, 0, 0, first.radius];
    if (rms(q, pts, miss) <= accept || !refined(q, pts, miss, accept) || !(q[4] > 0)) return first;
    const a = turn.tilted(q[0], q[1]).a;
    const point: Vec3 = [
        c0[0] + turn.u[0] * q[2] + turn.w[0] * q[3],
        c0[1] + turn.u[1] * q[2] + turn.w[1] * q[3],
        c0[2] + turn.u[2] * q[2] + turn.w[2] * q[3],
    ];
    return { kind: "cylinder", point, axis: a, radius: q[4] };
}

/** The algebraic sphere through the corners (linear in the centre and r² − |c|²). */
export function fitSphere(pts: readonly Vec3[]): Surface | undefined {
    if (pts.length < 4) return undefined;
    const c = mean(pts);
    const ata = Array.from({ length: 4 }, () => [0, 0, 0, 0]);
    const atb = [0, 0, 0, 0];
    for (const p of pts) {
        const d = sub(p, c);
        const row = [d[0], d[1], d[2], 1];
        const rhs = -dot(d, d);
        for (let i = 0; i < 4; i++) {
            atb[i] += row[i] * rhs;
            for (let j = 0; j < 4; j++) ata[i][j] += row[i] * row[j];
        }
    }
    const sol = solve(ata, atb);
    if (sol === undefined) return undefined;
    const o: Vec3 = [-sol[0] / 2, -sol[1] / 2, -sol[2] / 2];
    const r2 = dot(o, o) - sol[3];
    if (!(r2 > 0) || !Number.isFinite(r2)) return undefined;
    return { kind: "sphere", center: [c[0] + o[0], c[1] + o[1], c[2] + o[2]], radius: Math.sqrt(r2) };
}

/**
 * The axis of a surface of revolution: the one line every normal's line meets — on a cylinder, a
 * cone and a torus alike. In Plücker coordinates a line (a, M) meets the line through p along n
 * when a·(p × n) + M·n = 0, linear in the six numbers: the axis is the least eigenvector of a 6 × 6
 * matrix. The unit direction and the point of the axis nearest the feet's middle; undefined when
 * the normals do not pin a line down.
 */
export function axisByNormalLines(feet: readonly Vec3[], normals: readonly Vec3[]): [Vec3, Vec3] | undefined {
    if (normals.length < 5) return undefined;
    const o = mean(feet);
    const m = Array.from({ length: 6 }, () => new Array<number>(6).fill(0));
    for (let i = 0; i < feet.length; i++) {
        const row = [...cross(sub(feet[i], o), normals[i]), ...normals[i]];
        for (let a = 0; a < 6; a++) for (let b = 0; b < 6; b++) m[a][b] += row[a] * row[b];
    }
    const x = jacobiEigen(m).vectors[0];
    const len = Math.hypot(x[0], x[1], x[2]);
    if (!(len > 1e-9)) return undefined;
    const a: Vec3 = [x[0] / len, x[1] / len, x[2] / len];
    const big: Vec3 = [x[3] / len, x[4] / len, x[5] / len];
    const foot = cross(a, big);
    return [a, [o[0] + foot[0], o[1] + foot[1], o[2] + foot[2]]];
}

/** Each corner as (height along the axis, distance from it). */
export function profile(pts: readonly Vec3[], a: Vec3, on: Vec3): [number, number][] {
    return pts.map((p) => {
        const d = sub(p, on);
        const z = dot(d, a);
        return [z, Math.hypot(d[0] - a[0] * z, d[1] - a[1] * z, d[2] - a[2] * z)];
    });
}

/** The size of what the corners span. */
export function span(pts: readonly Vec3[]): number {
    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    for (const p of pts)
        for (let k = 0; k < 3; k++) {
            lo[k] = Math.min(lo[k], p[k]);
            hi[k] = Math.max(hi[k], p[k]);
        }
    return Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
}

/** A first fit off by more than this share of its span is some other surface: no fit to refine. */
const NOT_EVEN_CLOSE = 0.1;

/** A cone: in the axis's frame the corners lie on a line of distance against height. */
export function fitCone(
    pts: readonly Vec3[],
    feet: readonly Vec3[],
    normals: readonly Vec3[],
    accept: number,
): Surface | undefined {
    const axis = axisByNormalLines(feet, normals);
    if (axis === undefined) return undefined;
    const [a, on] = axis;
    const zr = profile(pts, a, on);
    const n = zr.length;
    const mz = zr.reduce((s, x) => s + x[0], 0) / n;
    const mr = zr.reduce((s, x) => s + x[1], 0) / n;
    const v = zr.reduce((s, x) => s + (x[0] - mz) ** 2, 0);
    if (v < 1e-12) return undefined; // no length along the axis to tell a slope from
    const k = zr.reduce((s, x) => s + (x[0] - mz) * (x[1] - mr), 0) / v;
    if (Math.abs(k) < 1e-3) return undefined; // a cylinder
    const h0 = mz - mr / k;
    const into: Vec3 = k > 0 ? a : [-a[0], -a[1], -a[2]];
    const turn = makeTurn(into);
    const q = [on[0] + a[0] * h0, on[1] + a[1] * h0, on[2] + a[2] * h0, 0, 0, Math.atan(Math.abs(k))];
    const miss: Miss = (x, p) => coneMiss(turn, x, p);
    if (rms(q, pts, miss) > NOT_EVEN_CLOSE * span(pts) || !refined(q, pts, miss, accept)) return undefined;
    const half = q[5];
    if (!(half > 1e-4 && half < Math.PI / 2 - 1e-4)) return undefined;
    return { kind: "cone", apex: [q[0], q[1], q[2]], axis: turn.tilted(q[3], q[4]).a, angle: half };
}

/** A torus: in the axis's frame the corners lie on a circle — the tube's section. */
export function fitTorus(
    pts: readonly Vec3[],
    feet: readonly Vec3[],
    normals: readonly Vec3[],
    accept: number,
): Surface | undefined {
    const axis = axisByNormalLines(feet, normals);
    if (axis === undefined) return undefined;
    const [a, on] = axis;
    const zr = profile(pts, a, on);
    const n = zr.length;
    const mz = zr.reduce((s, x) => s + x[0], 0) / n;
    const mr = zr.reduce((s, x) => s + x[1], 0) / n;
    const lhs = [
        [0, 0, 0],
        [0, 0, 0],
        [0, 0, 0],
    ];
    const rhs = [0, 0, 0];
    for (const [z, r] of zr) {
        const row = [r - mr, z - mz, 1];
        const b = -(row[0] * row[0] + row[1] * row[1]);
        for (let i = 0; i < 3; i++) {
            rhs[i] += row[i] * b;
            for (let j = 0; j < 3; j++) lhs[i][j] += row[i] * row[j];
        }
    }
    const sol = solve(lhs, rhs);
    if (sol === undefined) return undefined;
    const [cx, cy] = [-sol[0] / 2, -sol[1] / 2];
    const r2 = cx * cx + cy * cy - sol[2];
    const major = mr + cx;
    if (!(r2 > 0) || !(major > 0)) return undefined;
    const z0 = mz + cy;
    const turn = makeTurn(a);
    const q = [on[0] + a[0] * z0, on[1] + a[1] * z0, on[2] + a[2] * z0, 0, 0, major, Math.sqrt(r2)];
    const miss: Miss = (x, p) => torusMiss(turn, x, p);
    if (rms(q, pts, miss) > NOT_EVEN_CLOSE * span(pts) || !refined(q, pts, miss, accept)) return undefined;
    if (!(q[5] > 0 && q[6] > 0 && Number.isFinite(q[5]) && Number.isFinite(q[6]))) return undefined;
    return {
        kind: "torus",
        center: [q[0], q[1], q[2]],
        axis: turn.tilted(q[3], q[4]).a,
        major: q[5],
        minor: q[6],
    };
}

/** A residual and its derivatives by the parameters. */
export type Miss = (q: readonly number[], v: Vec3) => [number, number[]];

/** The frame an axis is turned in while a fit is refined: axis = base + s·u + t·w, made unit. */
export interface Turn {
    readonly base: Vec3;
    readonly u: Vec3;
    readonly w: Vec3;
    tilted(s: number, t: number): { a: Vec3; bys: Vec3; byt: Vec3 };
}

export function makeTurn(base: Vec3): Turn {
    const [u, w] = basis(base);
    return {
        base,
        u,
        w,
        tilted(s, t) {
            const m: Vec3 = [
                base[0] + u[0] * s + w[0] * t,
                base[1] + u[1] * s + w[1] * t,
                base[2] + u[2] * s + w[2] * t,
            ];
            const len = Math.hypot(m[0], m[1], m[2]);
            const a: Vec3 = [m[0] / len, m[1] / len, m[2] / len];
            const au = dot(a, u);
            const aw = dot(a, w);
            return {
                a,
                bys: [(u[0] - a[0] * au) / len, (u[1] - a[1] * au) / len, (u[2] - a[2] * au) / len],
                byt: [(w[0] - a[0] * aw) / len, (w[1] - a[1] * aw) / len, (w[2] - a[2] * aw) / len],
            };
        },
    };
}

/** How far `v` lies off the cylinder q = (tilt s, t, foot moved along u, w, radius), with derivatives. */
export function cylinderMiss(turn: Turn, c0: Vec3, q: readonly number[], v: Vec3): [number, number[]] {
    const { u, w } = turn;
    const { a, bys, byt } = turn.tilted(q[0], q[1]);
    const d: Vec3 = [
        v[0] - (c0[0] + u[0] * q[2] + w[0] * q[3]),
        v[1] - (c0[1] + u[1] * q[2] + w[1] * q[3]),
        v[2] - (c0[2] + u[2] * q[2] + w[2] * q[3]),
    ];
    const along = dot(d, a);
    const e: Vec3 = [d[0] - a[0] * along, d[1] - a[1] * along, d[2] - a[2] * along];
    const dist = Math.hypot(e[0], e[1], e[2]);
    if (dist < 1e-12) return [-q[4], [0, 0, 0, 0, -1]];
    const h: Vec3 = [e[0] / dist, e[1] / dist, e[2] / dist];
    const ha = dot(h, a);
    const dd0 = -(dot(h, bys) * along + ha * dot(d, bys));
    const dd1 = -(dot(h, byt) * along + ha * dot(d, byt));
    const dc0 = -(dot(h, u) - ha * dot(a, u));
    const dc1 = -(dot(h, w) - ha * dot(a, w));
    return [dist - q[4], [dd0, dd1, dc0, dc1, -1]];
}

/** How far `v` lies off the cone q = (apex xyz, tilt s, t, half-angle), signed, with derivatives. */
export function coneMiss(turn: Turn, q: readonly number[], v: Vec3): [number, number[]] {
    const { a, bys, byt } = turn.tilted(q[3], q[4]);
    const d: Vec3 = [v[0] - q[0], v[1] - q[1], v[2] - q[2]];
    const z = dot(d, a);
    const e: Vec3 = [d[0] - a[0] * z, d[1] - a[1] * z, d[2] - a[2] * z];
    const rho = Math.hypot(e[0], e[1], e[2]);
    const out: Vec3 = rho > 1e-15 ? [e[0] / rho, e[1] / rho, e[2] / rho] : [0, 0, 0];
    const [s, c] = [Math.sin(q[5]), Math.cos(q[5])];
    const byD: Vec3 = [out[0] * c - a[0] * s, out[1] * c - a[1] * s, out[2] * c - a[2] * s];
    const byAxis: Vec3 = [-out[0] * z * c - d[0] * s, -out[1] * z * c - d[1] * s, -out[2] * z * c - d[2] * s];
    return [
        rho * c - z * s,
        [-byD[0], -byD[1], -byD[2], dot(byAxis, bys), dot(byAxis, byt), -rho * s - z * c],
    ];
}

/** How far `v` lies off the torus q = (centre xyz, tilt s, t, major, minor), signed, with derivatives. */
export function torusMiss(turn: Turn, q: readonly number[], v: Vec3): [number, number[]] {
    const { a, bys, byt } = turn.tilted(q[3], q[4]);
    const d: Vec3 = [v[0] - q[0], v[1] - q[1], v[2] - q[2]];
    const z = dot(d, a);
    const e: Vec3 = [d[0] - a[0] * z, d[1] - a[1] * z, d[2] - a[2] * z];
    const rho = Math.hypot(e[0], e[1], e[2]);
    const out: Vec3 = rho > 1e-15 ? [e[0] / rho, e[1] / rho, e[2] / rho] : [0, 0, 0];
    const off = rho - q[5];
    const from = Math.max(Math.hypot(off, z), 1e-300);
    const byD: Vec3 = [
        (out[0] * off + a[0] * z) / from,
        (out[1] * off + a[1] * z) / from,
        (out[2] * off + a[2] * z) / from,
    ];
    const k = z / from;
    const byAxis: Vec3 = [(d[0] - out[0] * off) * k, (d[1] - out[1] * off) * k, (d[2] - out[2] * off) * k];
    return [from - q[6], [-byD[0], -byD[1], -byD[2], dot(byAxis, bys), dot(byAxis, byt), -off / from, -1]];
}

/** The root mean square of the residual over the corners. */
export function rms(q: readonly number[], pts: readonly Vec3[], miss: Miss): number {
    let s = 0;
    for (const p of pts) s += miss(q, p)[0] ** 2;
    return Math.sqrt(s / Math.max(pts.length, 1));
}

/** A first fit is taken — then refined in full — if a short run brings it within this many tolerances. */
const SHORT_REFINE_TO = 1;
/** How far past the tolerance a single corner may lie after the short run. */
const WORST_OFF = 1;

/**
 * Refine `q` (in place) in one short run on at most 60 corners, dropped at its third step unless
 * the miss has halved — an organic patch is no torus, and every step on it is paid for nothing —
 * then, if it came within `accept` at its worst corner (not the mean: two dozen corners of an
 * organic patch take a torus of seven numbers within the tolerance on the mean and still leave one
 * out), in full. Whether it came within.
 */
export function refined(q: number[], pts: readonly Vec3[], miss: Miss, accept: number): boolean {
    const first = rms(q, pts, miss);
    const now = refine(q, pts, miss, 23, 60, [3, first / 2], accept);
    if (now > accept) return false;
    for (const p of pts) if (Math.abs(miss(q, p)[0]) > WORST_OFF * accept) return false;
    refine(q, pts, miss, 20, 1500, undefined, accept / (SHORT_REFINE_TO * 10));
    return true;
}

/**
 * Least squares on the corners' distances: Gauss–Newton with a Marquardt damping. At most `most`
 * corners, evenly picked, for at most `steps` steps, stopped once the RMS miss is within `enough`
 * or a step gains less than a ten-thousandth; `giveUp` = [step, rms] drops a run not closing in.
 * The RMS miss reached.
 */
export function refine(
    q: number[],
    pts: readonly Vec3[],
    miss: Miss,
    steps: number,
    most: number,
    giveUp: [number, number] | undefined,
    enough: number,
): number {
    const stride = Math.max(1, Math.ceil(pts.length / most));
    const used: Vec3[] = [];
    for (let i = 0; i < pts.length; i += stride) used.push(pts[i]);
    const n = q.length;
    const cost = (x: readonly number[]) => {
        let s = 0;
        for (const p of used) s += miss(x, p)[0] ** 2;
        return s;
    };
    let now = cost(q);
    let damping = 1e-3;
    for (let step = 0; step < steps; step++) {
        const offBy = Math.sqrt(now / Math.max(used.length, 1));
        if (offBy <= enough || (giveUp !== undefined && step === giveUp[0] && offBy > giveUp[1])) break;
        const lhs = Array.from({ length: n }, () => new Array<number>(n).fill(0));
        const rhs = new Array<number>(n).fill(0);
        for (const p of used) {
            const [r, g] = miss(q, p);
            for (let a = 0; a < n; a++) {
                rhs[a] -= g[a] * r;
                for (let b = 0; b < n; b++) lhs[a][b] += g[a] * g[b];
            }
        }
        for (let k = 0; k < n; k++) lhs[k][k] = lhs[k][k] * (1 + damping) + 1e-300;
        const dq = solve(lhs, rhs);
        if (dq === undefined) break;
        const next = q.map((x, k) => x + dq[k]);
        const then = cost(next);
        if (then < now) {
            const gained = now - then;
            for (let k = 0; k < n; k++) q[k] = next[k];
            now = then;
            damping *= 0.3;
            if (gained <= 1e-4 * now) break;
        } else {
            damping *= 10;
            if (damping > 1e12) break;
        }
    }
    return Math.sqrt(now / Math.max(used.length, 1));
}
