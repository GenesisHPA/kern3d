// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { cross, dot, normalize, sub, type TriMesh, type Vec3, vertex } from "../mesh";
import type { Boundaries } from "./boundary";

/**
 * WHERE A FACE ROUND ITS AXIS GETS ITS SEAM. A band of a cylinder, a cone, a torus or a sphere —
 * a hole's wall between its two rims — is bounded by loops that go once round the axis, and the
 * kernel's mending lays a seam along the surface's own start angle; where that seam crosses a rim
 * between its vertices, the mending splits the rim on the band's face alone — the face beside keeps
 * it whole and the two never pair (a slanted cylinder's wall: four sides unmet, the wall back to
 * triangles). So every border a winding loop runs along is cut beforehand where the seam crosses
 * it, for the faces on both sides alike: the seam then runs between vertices that are there.
 */

/** A point an edge is cut at: on its segment `seg` (from vertex `seg` to the next), `t` along it. */
export interface Cut {
    readonly seg: number;
    readonly t: number;
    readonly point: Vec3;
    /** The seam's angle, zero on it: a cut put on the edge's curve is brought back onto the seam by it. */
    readonly angle?: (p: Vec3) => number;
}

/** The start of a periodic surface's angle: a half-plane through its axis (`u`), or a tube's start (`v`). */
export interface SeamFrame {
    readonly center: Vec3;
    readonly axis: Vec3;
    /** The way from the axis to the seam (u = 0). */
    readonly x: Vec3;
    /** For a torus: the tube's middle radius and the tube angle v = 0 starts at. */
    readonly tube?: { readonly major: number; readonly start: number };
}

/** The angle about the axis from the seam, in (−π, π]. */
function turnOf(f: SeamFrame, p: Vec3): number {
    const d = sub(p, f.center);
    const y = cross(f.axis, f.x);
    return Math.atan2(dot(d, y), dot(d, f.x));
}

/** The tube angle of a torus from its start, in (−π, π]. */
function tubeOf(f: SeamFrame, p: Vec3): number {
    const tube = f.tube!;
    const d = sub(p, f.center);
    const h = dot(d, f.axis);
    const rho = Math.hypot(d[0] - f.axis[0] * h, d[1] - f.axis[1] * h, d[2] - f.axis[2] * h);
    const phi = Math.atan2(h, rho - tube.major) - tube.start;
    return Math.atan2(Math.sin(phi), Math.cos(phi));
}

/** How far a loop's vertices turn by `angle` in all: ±2π for a loop once round. */
function winding(points: readonly Vec3[], angle: (p: Vec3) => number): number {
    let sum = 0;
    for (let i = 0; i < points.length; i++) {
        let d = angle(points[(i + 1) % points.length]) - angle(points[i]);
        if (d > Math.PI) d -= 2 * Math.PI;
        if (d < -Math.PI) d += 2 * Math.PI;
        sum += d;
    }
    return sum;
}

/**
 * The cuts of every edge of `bounds`: where the loops of each region with a seam frame that wind
 * round it cross the seam. `frames[r]` the frame of region `r`'s surface (undefined: no seam).
 */
export function seamCuts(
    mesh: TriMesh,
    bounds: Boundaries,
    frames: readonly (SeamFrame | undefined)[],
): Map<number, Cut[]> {
    const cuts = new Map<number, Cut[]>();
    const add = (e: number, c: Cut) => {
        const list = cuts.get(e) ?? [];
        if (!list.some((x) => x.seg === c.seg && Math.abs(x.t - c.t) < 1e-9)) list.push(c);
        cuts.set(e, list);
    };
    frames.forEach((frame, r) => {
        if (frame === undefined) return;
        const angles: ((p: Vec3) => number)[] = [(p) => turnOf(frame, p)];
        if (frame.tube !== undefined) angles.push((p) => tubeOf(frame, p));
        for (const loop of bounds.loops[r]) {
            const walked = loop.flatMap(([e, forward]) => {
                const edge = bounds.edges[e];
                const n = edge.closed ? edge.verts.length : edge.verts.length - 1;
                const sides = Array.from({ length: n }, (_, i) => ({ e, seg: i }));
                return forward ? sides : sides.reverse();
            });
            const points = loop.flatMap(([e, forward]) => {
                const edge = bounds.edges[e];
                const v = edge.closed ? edge.verts : edge.verts.slice(0, -1);
                return (forward ? v : [...edge.verts].reverse().slice(0, edge.closed ? undefined : -1)).map(
                    (i) => vertex(mesh, i),
                );
            });
            for (const angle of angles) {
                if (Math.abs(Math.abs(winding(points, angle)) - 2 * Math.PI) > 0.5) continue;
                for (const { e, seg } of walked) {
                    const c = crossing(mesh, bounds, e, seg, angle);
                    if (c !== undefined) add(e, c);
                }
            }
        }
    });
    for (const list of cuts.values()) list.sort((a, b) => a.seg - b.seg || a.t - b.t);
    return cuts;
}

/** Where segment `seg` of edge `e` crosses angle 0 (not its ±π jump), found by halving. */
function crossing(
    mesh: TriMesh,
    bounds: Boundaries,
    e: number,
    seg: number,
    angle: (p: Vec3) => number,
): Cut | undefined {
    const edge = bounds.edges[e];
    const a = vertex(mesh, edge.verts[seg]);
    const b = vertex(mesh, edge.verts[(seg + 1) % edge.verts.length]);
    const [fa, fb] = [angle(a), angle(b)];
    if (fa === 0) return atVertex(edge, seg, a, angle);
    if (Math.sign(fa) === Math.sign(fb) || fb === 0 || Math.abs(fa - fb) > Math.PI) return undefined;
    let [lo, hi] = [0, 1];
    for (let i = 0; i < 60; i++) {
        const mid = (lo + hi) / 2;
        const f = angle(lerp(a, b, mid));
        if (Math.sign(f) === Math.sign(fa)) lo = mid;
        else hi = mid;
    }
    const t = (lo + hi) / 2;
    // A SEAM THROUGH A VERTEX CUTS NOTHING: within the kernel's confusion of one it is that vertex — a
    // cut 1e-13 mm short of a rim's corner made a piece no edge can be built on, and the band no face
    const length = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    if (t * length <= CONFUSION) return atVertex(edge, seg, a, angle);
    if ((1 - t) * length <= CONFUSION) return atVertex(edge, seg + 1, b, angle);
    return { seg, t, point: lerp(a, b, t), angle };
}

/**
 * Within this of a vertex a seam passes through it: ten times OCCT's `Precision::Confusion` — a cut
 * 3e-7 mm off a corner left a side too short to orient.
 */
const CONFUSION = 1e-6;

/** A cut at vertex `seg` of the edge; none at an open edge's ends — they are corners already. */
function atVertex(
    edge: { closed: boolean; verts: readonly number[] },
    seg: number,
    at: Vec3,
    angle: (p: Vec3) => number,
): Cut | undefined {
    if (!edge.closed && (seg <= 0 || seg >= edge.verts.length - 1)) return undefined;
    return { seg: seg % edge.verts.length, t: 0, point: at, angle };
}

function lerp(a: Vec3, b: Vec3, t: number): Vec3 {
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

/** The unit way from the axis through `center` along `axis` to `p`. */
export function radialOf(center: Vec3, axis: Vec3, p: Vec3): Vec3 {
    const d = sub(p, center);
    const h = dot(d, axis);
    return normalize([d[0] - axis[0] * h, d[1] - axis[1] * h, d[2] - axis[2] * h]);
}
