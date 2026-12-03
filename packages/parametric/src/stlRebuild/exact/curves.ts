// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.
//
// Algorithm after QymCAD (QymIs Tech, AGPL-3.0), crates/qymcad-meshfit (curve.rs, boundary.rs `settle`).

import { cross, dot, normalize, sub, type Vec3 } from "../mesh";
import type { Primitive } from "../primitive";
import { solve } from "../primitive";

/**
 * THE CURVE AN EDGE RUNS ALONG, from the two surfaces it parts. Two planes meet in a line; two
 * surfaces turning about one axis — a cylinder, a cone, a sphere, a torus, or a plane square to the
 * axis — meet in circles, found in the cut through the axis where each surface is a curve of
 * height against distance; a plane meets a cylinder at a slant in an ellipse. Every curve is
 * checked against the edge's own points; where none fits the edge keeps its points.
 */
export type EdgeCurve =
    | { readonly kind: "line" }
    | { readonly kind: "circle"; readonly center: Vec3; readonly axis: Vec3; readonly radius: number }
    | {
          readonly kind: "ellipse";
          readonly center: Vec3;
          readonly normal: Vec3;
          readonly majorDir: Vec3;
          readonly major: number;
          readonly minor: number;
      }
    | { readonly kind: "points" };

/** Axes this close are one axis: 0.2°. */
const SAME_AXIS = 0.0035;

/** The curve two surfaces meet in along the edge's points, or `points` where no line, circle or ellipse holds them. */
export function edgeCurve(
    a: Primitive | undefined,
    b: Primitive | undefined,
    pts: readonly Vec3[],
    closed: boolean,
    tol: number,
): EdgeCurve {
    if (a === undefined || b === undefined || a.kind === "free" || b.kind === "free")
        return { kind: "points" };
    const near = 10 * tol + 0.02 * Math.max(size(a), size(b));
    const axis = commonAxis(a, b, near);
    const candidates: EdgeCurve[] = [];
    if (axis !== undefined) {
        const c = circleAbout(a, b, axis[0], axis[1], pts);
        if (c !== undefined) candidates.push(c);
    }
    if (straight(a, b)) candidates.push({ kind: "line" });
    const e = ellipse(a, b);
    if (e !== undefined) candidates.push(e);
    return candidates.find((c) => fits(c, pts, closed, tol, a, b)) ?? { kind: "points" };
}

/** The radius a surface curves by; zero for a plane and a cone. */
function size(s: Primitive): number {
    switch (s.kind) {
        case "cylinder":
        case "sphere":
            return s.radius;
        case "torus":
            return s.major;
        default:
            return 0;
    }
}

const at = (o: Vec3, u: Vec3, k: number): Vec3 => [o[0] + u[0] * k, o[1] + u[1] * k, o[2] + u[2] * k];
const neg = (u: Vec3): Vec3 => [-u[0], -u[1], -u[2]];

function offAxis(q: Vec3, o: Vec3, u: Vec3): number {
    const d = sub(q, o);
    const h = dot(d, u);
    return Math.hypot(d[0] - u[0] * h, d[1] - u[1] * h, d[2] - u[2] * h);
}

/** The axis (point, unit direction) both surfaces turn about, or undefined. */
function commonAxis(a: Primitive, b: Primitive, near: number): [Vec3, Vec3] | undefined {
    const own = (s: Primitive): [Vec3, Vec3] | undefined =>
        s.kind === "cylinder"
            ? [s.point, s.axis]
            : s.kind === "cone"
              ? [s.apex, s.axis]
              : s.kind === "torus"
                ? [s.center, s.axis]
                : undefined;
    const parallel = (x: Vec3, y: Vec3) => Math.abs(dot(x, y)) > Math.cos(SAME_AXIS);
    const withAxis = (s: Primitive, ax: [Vec3, Vec3]): [Vec3, Vec3] | undefined => {
        if (s.kind === "plane")
            return parallel(s.normal, ax[1])
                ? [ax[0], dot(s.normal, ax[1]) < 0 ? neg(s.normal) : s.normal]
                : undefined;
        if (s.kind === "sphere") return offAxis(s.center, ax[0], ax[1]) < near ? ax : undefined;
        const o = own(s);
        return o !== undefined && parallel(o[1], ax[1]) && offAxis(o[0], ax[0], ax[1]) < near
            ? ax
            : undefined;
    };
    const [oa, ob] = [own(a), own(b)];
    if (oa !== undefined) return withAxis(b, oa);
    if (ob !== undefined) return withAxis(a, ob);
    if (a.kind === "plane" && b.kind === "sphere") return [b.center, a.normal];
    if (a.kind === "sphere" && b.kind === "plane") return [a.center, b.normal];
    if (a.kind === "sphere" && b.kind === "sphere") {
        const d = sub(b.center, a.center);
        return Math.hypot(...d) > 1e-9 ? [a.center, normalize(d)] : undefined;
    }
    return undefined;
}

/** How far the point at height `h` along the axis and distance `rho` from it lies off `s`, in the cut through the axis. */
function profileMiss(s: Primitive, o: Vec3, u: Vec3, h: number, rho: number): number {
    const height = (q: Vec3) => dot(u, sub(q, o));
    switch (s.kind) {
        case "plane":
            return h - height(at([0, 0, 0], s.normal, s.d));
        case "cylinder":
            return rho - s.radius;
        case "cone":
            return (
                rho * Math.cos(s.angle) - (h - height(s.apex)) * Math.sign(dot(u, s.axis)) * Math.sin(s.angle)
            );
        case "sphere":
            return Math.hypot(h - height(s.center), rho) - s.radius;
        case "torus":
            return Math.hypot(rho - s.major, h - height(s.center)) - s.minor;
        default:
            return Number.POSITIVE_INFINITY;
    }
}

/** The circle the surfaces meet in about the axis, nearest the edge's points. */
function circleAbout(
    a: Primitive,
    b: Primitive,
    o: Vec3,
    u: Vec3,
    pts: readonly Vec3[],
): EdgeCurve | undefined {
    let h = 0;
    let rho = 0;
    for (const q of pts) {
        h += dot(u, sub(q, o));
        rho += offAxis(q, o, u);
    }
    const n = Math.max(pts.length, 1);
    const x = settle([h / n, rho / n], (y) => [
        profileMiss(a, o, u, y[0], y[1]),
        profileMiss(b, o, u, y[0], y[1]),
    ]);
    return x[1] > 1e-9 ? { kind: "circle", center: at(o, u, x[0]), axis: u, radius: x[1] } : undefined;
}

/** Whether the surfaces meet in straight lines: two planes, or a plane along a cylinder's axis. */
function straight(a: Primitive, b: Primitive): boolean {
    if (a.kind === "plane" && b.kind === "plane") return Math.hypot(...cross(a.normal, b.normal)) > 1e-9;
    const pc =
        a.kind === "plane" && b.kind === "cylinder"
            ? [a, b]
            : a.kind === "cylinder" && b.kind === "plane"
              ? [b, a]
              : undefined;
    if (pc === undefined) return false;
    const [p, c] = pc;
    return (
        p.kind === "plane" && c.kind === "cylinder" && Math.abs(dot(p.normal, c.axis)) <= Math.sin(SAME_AXIS)
    );
}

/** The ellipse a plane cuts a cylinder in at a slant. */
function ellipse(a: Primitive, b: Primitive): EdgeCurve | undefined {
    const plane = a.kind === "plane" ? a : b.kind === "plane" ? b : undefined;
    const cyl = a.kind === "cylinder" ? a : b.kind === "cylinder" ? b : undefined;
    if (plane?.kind !== "plane" || cyl?.kind !== "cylinder") return undefined;
    const cos = dot(plane.normal, cyl.axis);
    if (Math.abs(cos) < 1e-3 || Math.abs(cos) > Math.cos(SAME_AXIS)) return undefined;
    const center = at(cyl.point, cyl.axis, (plane.d - dot(plane.normal, cyl.point)) / cos);
    const small = normalize(cross(cyl.axis, plane.normal));
    const big = normalize(cross(plane.normal, small));
    return {
        kind: "ellipse",
        center,
        normal: plane.normal,
        majorDir: big,
        major: cyl.radius / Math.abs(cos),
        minor: cyl.radius,
    };
}

/**
 * Whether every point of the edge lies on the curve: within ten tolerances, wider by the room two
 * tangent surfaces leave (a point within the tolerance of both stands up to √(2·tol·radius) off the
 * line they touch along) — and whether the points show the arc.
 */
function fits(
    c: EdgeCurve,
    pts: readonly Vec3[],
    closed: boolean,
    tol: number,
    a: Primitive,
    b: Primitive,
): boolean {
    const reach = 10 * tol + 2 * Math.sqrt(2 * tol * Math.max(size(a), size(b)));
    if (c.kind === "line") {
        if (pts.length < 2) return false;
        const p0 = pts[0];
        const dir = normalize(sub(pts[pts.length - 1], p0));
        return pts.every((q) => offAxis(q, p0, dir) <= reach);
    }
    if (c.kind === "points") return true;
    return pts.every((q) => conicMiss(c, q) <= reach) && shown(c, pts, closed);
}

/** How far `q` lies off a circle or an ellipse. */
export function conicMiss(c: EdgeCurve, q: Vec3): number {
    if (c.kind === "circle") {
        const d = sub(q, c.center);
        const h = dot(d, c.axis);
        return Math.hypot(h, offAxis(q, c.center, c.axis) - c.radius);
    }
    if (c.kind === "ellipse") {
        const d = sub(q, c.center);
        const small = cross(c.normal, c.majorDir);
        const [x, y] = [dot(d, c.majorDir), dot(d, small)];
        const t = Math.atan2(y / c.minor, x / c.major);
        return Math.hypot(dot(d, c.normal), Math.hypot(x - c.major * Math.cos(t), y - c.minor * Math.sin(t)));
    }
    return 0;
}

/**
 * Whether the edge's points show the arc: no step between neighbours turns more than a right angle
 * about the centre. Any circle passes through two points — the straight side of a triangle was
 * taken for 160° of an arc and its face took 3 400 times its triangle.
 */
function shown(c: EdgeCurve, pts: readonly Vec3[], closed: boolean): boolean {
    if (c.kind !== "circle" && c.kind !== "ellipse") return true;
    if (pts.length < 2) return false;
    const [o, u] = c.kind === "circle" ? [c.center, c.axis] : [c.center, c.normal];
    const radial = (q: Vec3): Vec3 => {
        const d = sub(q, o);
        const h = dot(d, u);
        return [d[0] - u[0] * h, d[1] - u[1] * h, d[2] - u[2] * h];
    };
    const angle = (p: Vec3, q: Vec3) => {
        const [x, y] = [radial(p), radial(q)];
        const l = Math.hypot(...x) * Math.hypot(...y);
        return l > 0 ? Math.acos(Math.max(-1, Math.min(1, dot(x, y) / l))) : Math.PI;
    };
    for (let i = 0; i + 1 < pts.length; i++) if (angle(pts[i], pts[i + 1]) > Math.PI / 2) return false;
    return !closed || angle(pts[pts.length - 1], pts[0]) <= Math.PI / 2;
}

/**
 * The numbers nearest `start` bringing every residual to zero as nearly as they allow: damped least
 * squares by central differences, ON A LEASH of four times the worst residual at `start` — faces
 * meeting at a graze lead a point far off, and there the exact meeting says nothing the mesh does.
 */
export function settle(start: readonly number[], residuals: (x: readonly number[]) => number[]): number[] {
    const cost = (x: readonly number[]) => residuals(x).reduce((s, r) => s + r * r, 0);
    const leash = 4 * residuals(start).reduce((m, r) => Math.max(m, Math.abs(r)), 0);
    let x = [...start];
    let c = cost(x);
    let damping = 1e-6;
    for (let it = 0; it < 50 && c >= 1e-26; it++) {
        const h = 1e-7 * (1 + Math.hypot(...x));
        const r = residuals(x);
        const cols = x.map((_, k) => {
            const up = [...x];
            const down = [...x];
            up[k] += h;
            down[k] -= h;
            const ru = residuals(up);
            const rd = residuals(down);
            return ru.map((v, i) => (v - rd[i]) / (2 * h));
        });
        const jtj = cols.map((ci) => cols.map((cj) => ci.reduce((s, v, i) => s + v * cj[i], 0)));
        const jtr = cols.map((ci) => ci.reduce((s, v, i) => s + v * r[i], 0));
        const scale = Math.max(
            jtj.reduce((s, row, i) => s + row[i], 0),
            1e-30,
        );
        let better = false;
        for (let tries = 0; tries < 12 && !better; tries++) {
            const m = jtj.map((row, i) => row.map((v, j) => (i === j ? v + damping * scale : v)));
            const step = solve(
                m,
                jtr.map((v) => -v),
            );
            if (step !== undefined) {
                const y = x.map((v, k) => v + step[k]);
                const cy = cost(y);
                if (cy < c && Math.hypot(...y.map((v, k) => v - start[k])) <= leash) {
                    x = y;
                    c = cy;
                    damping = Math.max(damping * 0.1, 1e-12);
                    better = true;
                    continue;
                }
            }
            damping *= 10;
        }
        if (!better) break;
    }
    return x;
}
