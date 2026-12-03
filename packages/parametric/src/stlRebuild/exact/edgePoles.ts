// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { cross, dot, normalize, sub, type Vec3 } from "../mesh";
import type { EdgeCurve } from "./curves";

/**
 * The poles of an edge's curve as a (rational) B-spline the kernel builds an edge from — running
 * EXACTLY through the edge's end vertices, the mesh's own, so every face built on an edge meets the
 * others at its corners to the last digit whatever the sewing's tolerance.
 *
 * An arc of a circle or an ellipse is a rational quadratic in pieces of at most a right angle: the
 * ends of a piece on the curve, the middle pole where the tangents at them meet, weighted by the
 * cosine of half the piece's turn; the first and last poles are then put on the edge's own end
 * vertices (they lie on the curve within the tolerance). A run of points with no curve is a
 * polyline: a B-spline of degree one through them.
 */
export interface SplinePoles {
    readonly poles: Vec3[];
    /** Empty for a non-rational spline. */
    readonly weights: number[];
    /** The flat knot vector: poles + degree + 1 numbers. */
    readonly knots: number[];
    readonly degree: number;
}

/** How far the angle `b` lies past `a` turning forwards, in [0, 2π). */
function ahead(a: number, b: number): number {
    const d = (b - a) % (2 * Math.PI);
    return d < 0 ? d + 2 * Math.PI : d;
}

/** The arc of a circle or an ellipse along `pts` (a closed edge goes once round from its first point). */
export function conicPoles(c: EdgeCurve, pts: readonly Vec3[], closed: boolean): SplinePoles | undefined {
    if ((c.kind !== "circle" && c.kind !== "ellipse") || pts.length < 2) return undefined;
    const center = c.center;
    const normal = c.kind === "circle" ? c.axis : c.normal;
    const x =
        c.kind === "circle"
            ? normalize(sub(sub(pts[0], center), scaled(normal, dot(sub(pts[0], center), normal))))
            : c.majorDir;
    const y = cross(normal, x);
    const [a, b] = c.kind === "circle" ? [c.radius, c.radius] : [c.major, c.minor];
    const param = (q: Vec3) => {
        const d = sub(q, center);
        return Math.atan2(dot(d, y) / b, dot(d, x) / a);
    };
    const t0 = param(pts[0]);
    let sweep: number;
    let forwards: boolean;
    if (closed) {
        forwards = ahead(t0, param(pts[1])) < Math.PI;
        sweep = 2 * Math.PI;
    } else {
        const tz = param(pts[pts.length - 1]);
        const tm = param(pts[Math.floor(pts.length / 2)]);
        forwards = pts.length < 3 ? ahead(t0, tz) <= Math.PI : ahead(t0, tm) <= ahead(t0, tz);
        sweep = forwards ? ahead(t0, tz) : ahead(tz, t0);
        if (sweep < 1e-9) return undefined;
    }
    const pieces = Math.max(1, Math.ceil(sweep / (Math.PI / 2) - 1e-9));
    const step = (forwards ? 1 : -1) * (sweep / pieces);
    const on = (t: number, k = 1): Vec3 => [
        center[0] + (a * Math.cos(t) * x[0] + b * Math.sin(t) * y[0]) * k,
        center[1] + (a * Math.cos(t) * x[1] + b * Math.sin(t) * y[1]) * k,
        center[2] + (a * Math.cos(t) * x[2] + b * Math.sin(t) * y[2]) * k,
    ];
    const poles: Vec3[] = [];
    const weights: number[] = [];
    const w = Math.cos(Math.abs(step) / 2);
    for (let i = 0; i < pieces; i++) {
        const ti = t0 + i * step;
        if (i === 0) {
            poles.push(on(ti));
            weights.push(1);
        }
        // the middle pole: the point at the piece's middle angle pushed out by 1/cos(half turn) —
        // for an ellipse the affine image of the circle's, which keeps it rational and exact
        poles.push(on(ti + step / 2, 1 / w));
        weights.push(w);
        poles.push(on(ti + step));
        weights.push(1);
    }
    poles[0] = pts[0];
    poles[poles.length - 1] = closed ? pts[0] : pts[pts.length - 1];
    const knots = [0, 0, 0];
    for (let i = 1; i < pieces; i++) knots.push(i, i);
    knots.push(pieces, pieces, pieces);
    return { poles, weights, knots, degree: 2 };
}

/** A polyline through the points (closed: back to the first) as a B-spline of degree one. */
export function polylinePoles(pts: readonly Vec3[], closed: boolean): SplinePoles | undefined {
    const poles: Vec3[] = [];
    for (const p of closed ? [...pts, pts[0]] : pts)
        if (poles.length === 0 || Math.hypot(...sub(p, poles[poles.length - 1])) > 1e-12) poles.push(p);
    if (poles.length < 2) return undefined;
    const knots = [0];
    let run = 0;
    for (let i = 0; i < poles.length; i++) {
        if (i > 0) run += Math.hypot(...sub(poles[i], poles[i - 1]));
        knots.push(run);
    }
    knots.push(run);
    return { poles, weights: [], knots, degree: 1 };
}

function scaled(v: Vec3, k: number): Vec3 {
    return [v[0] * k, v[1] * k, v[2] * k];
}
