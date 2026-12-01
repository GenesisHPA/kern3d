// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.
//
// Algorithm after QymCAD (QymIs Tech, AGPL-3.0), crates/qymcad-meshfit (regions/grower.rs).

import { cross, dot, length, normalize, sub, type Vec3, vertex } from "../mesh";
import type { Primitive } from "../primitive";
import {
    circleAbout,
    fitCone,
    fitCylinder,
    fitPlane,
    fitSphere,
    fitTorus,
    normalAt,
    type Surface,
    surfaceDistance,
} from "./fits";
import type { FitMesh, FitTolerance } from "./prep";

export type Kind = "plane" | "cylinder" | "cone" | "sphere" | "torus";

/** How few triangles a region may have and still be joined (an organic mesh's tiles are 3–5). */
export const MERGE_FROM = 8;

/** No region owns the triangle yet. */
export const NONE = -1;

/** The share of a region a refit may leave behind: its triangles off the better surface go back. */
const MAY_LEAVE = 10;

/** What every fit of a set of triangles reads, gathered once. */
export interface Sample {
    readonly tris: readonly number[];
    readonly pts: Vec3[];
    readonly normals: Vec3[];
    corners?: { feet: Vec3[]; normals: Vec3[] };
}

/** A region grown from a seed over the triangles that lie on its surface. */
export class Grower {
    readonly cosSharp: number;
    readonly cosAngle: number;
    private readonly memberStamp: Int32Array;
    private readonly triedStamp: Int32Array;
    private readonly vertexStamp: Int32Array;
    private stamp = 0;

    constructor(
        readonly fm: FitMesh,
        readonly tol: FitTolerance,
    ) {
        this.cosSharp = Math.cos((tol.sharpDeg * Math.PI) / 180);
        this.cosAngle = Math.cos((tol.angleDeg * Math.PI) / 180);
        const n = fm.mesh.areas.length;
        this.memberStamp = new Int32Array(n);
        this.triedStamp = new Int32Array(n);
        this.vertexStamp = new Int32Array(fm.mesh.positions.length / 3);
    }

    get count(): number {
        return this.fm.mesh.areas.length;
    }

    corner(t: number, k: number): Vec3 {
        return vertex(this.fm.mesh, this.fm.mesh.triangles[3 * t + k]);
    }

    centroid(t: number): Vec3 {
        const [a, b, c] = [this.corner(t, 0), this.corner(t, 1), this.corner(t, 2)];
        return [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3];
    }

    normal(t: number): Vec3 {
        const n = this.fm.mesh.normals;
        return [n[3 * t], n[3 * t + 1], n[3 * t + 2]];
    }

    area(t: number): number {
        return this.fm.mesh.areas[t];
    }

    neighbour(t: number, k: number): number {
        return this.fm.neighbours[3 * t + k];
    }

    isSliver(t: number): boolean {
        return this.fm.sliver[t] === 1;
    }

    /** Whether the edge between `t` and `u` is sharper than the threshold (never at a sliver). */
    sharp(t: number, u: number): boolean {
        return !this.isSliver(t) && !this.isSliver(u) && dot(this.normal(t), this.normal(u)) < this.cosSharp;
    }

    cornersOn(t: number, s: Primitive): boolean {
        for (let k = 0; k < 3; k++)
            if (!(surfaceDistance(s, this.corner(t, k)) <= this.tol.distance)) return false;
        return true;
    }

    /**
     * Whether the triangle is wide enough for its normal to mean something: corners moved within the
     * distance tolerance turn it by up to atan(2·tolerance / h), h its least height.
     */
    normalTrusted(t: number): boolean {
        const [a, b, c] = [this.corner(t, 0), this.corner(t, 1), this.corner(t, 2)];
        const longest = Math.max(length(sub(b, a)), length(sub(c, b)), length(sub(a, c)));
        const least = length(cross(sub(b, a), sub(c, a))) / Math.max(longest, 1e-300);
        return least * Math.tan((this.tol.angleDeg * Math.PI) / 180) >= 2 * this.tol.distance;
    }

    /**
     * Whether triangle `t` lies on `s`: its corners within the distance, its normal within the angle
     * of the surface's (either way round: a hole's wall faces its axis) — compared at the centre of
     * the circle through the corners, where a triangle on a sphere has its normal through the centre
     * (at the centroid of a skewed one they part by degrees, and corner spheres came apart), and at
     * the centroid, for a long blunt triangle whose circle's centre stands far aside.
     */
    fits(t: number, s: Primitive): boolean {
        if (!this.cornersOn(t, s)) return false;
        if (this.isSliver(t)) return true;
        const n = this.normal(t);
        const agrees = (q: Vec3) => {
            const m = normalAt(s, q);
            return m !== undefined && Math.abs(dot(m, n)) >= this.cosAngle;
        };
        return agrees(this.circumcentre(t)) || agrees(this.centroid(t));
    }

    circumcentre(t: number): Vec3 {
        const [a, b, c] = [this.corner(t, 0), this.corner(t, 1), this.corner(t, 2)];
        const ab = sub(b, a);
        const ac = sub(c, a);
        const n = cross(ab, ac);
        const nn = dot(n, n);
        if (nn < 1e-30) return this.centroid(t);
        const p = cross(n, ab);
        const q = cross(ac, n);
        const [kp, kq] = [dot(ac, ac) / (2 * nn), dot(ab, ab) / (2 * nn)];
        return [a[0] + p[0] * kp + q[0] * kq, a[1] + p[1] * kp + q[1] * kq, a[2] + p[2] * kp + q[2] * kq];
    }

    /** The seed and its unowned neighbours `rings` out, not across a sharp edge. */
    patch(seed: number, rings: number, owner: Int32Array): number[] {
        const out = [seed];
        let ring = [seed];
        for (let r = 0; r < rings; r++) {
            const next: number[] = [];
            for (const t of ring) {
                for (let k = 0; k < 3; k++) {
                    const u = this.neighbour(t, k);
                    if (u < 0 || owner[u] !== NONE || this.isSliver(u) || out.includes(u) || this.sharp(t, u))
                        continue;
                    out.push(u);
                    next.push(u);
                }
            }
            ring = next;
        }
        return out;
    }

    /**
     * The surfaces of `kind` a seed may lie on, each to be grown and the widest kept. ONE GUESS FROM
     * A PATCH IS NOT ENOUGH: at the end of a rounding's strip the patch reaches into the corner
     * sphere and the axis from those mixed normals is askew. The axis of a cylinder is square to the
     * normals of any two of its triangles, so every neighbour of the seed gives an axis of its own.
     */
    guesses(seed: number, kind: Kind, owner: Int32Array): Surface[] {
        const out: Surface[] = [];
        const push = (s: Surface | undefined) => {
            if (s !== undefined) out.push(s);
        };
        switch (kind) {
            case "plane": {
                const n = this.normal(seed);
                out.push({ kind: "plane", normal: n, d: dot(n, this.centroid(seed)) });
                break;
            }
            case "cylinder": {
                for (let k = 0; k < 3; k++) {
                    const u = this.neighbour(seed, k);
                    if (u < 0 || owner[u] !== NONE || this.isSliver(u) || this.sharp(seed, u)) continue;
                    const ax = cross(this.normal(seed), this.normal(u));
                    if (!(length(ax) > 1e-9)) continue;
                    push(circleAbout(this.cornersOf([seed, u]), normalize(ax)));
                }
                const near = this.patch(seed, 2, owner);
                push(this.fit(near, kind));
                // and from the part of the patch turned from the seed by less than the angle: three
                // triangles of a sphere beside a cylinder put the axis across the wall
                const ns = this.normal(seed);
                push(
                    this.fit(
                        near.filter((t) => dot(this.normal(t), ns) >= this.cosAngle),
                        kind,
                    ),
                );
                break;
            }
            case "sphere":
                push(this.fit(this.patch(seed, 1, owner), kind));
                push(this.fit(this.patch(seed, 2, owner), kind));
                break;
            default:
                // a cone and a torus need their normals to spread along the axis too
                push(this.fit(this.patch(seed, 2, owner), kind));
                push(this.fit(this.patch(seed, 3, owner), kind));
        }
        return out;
    }

    /** The distinct corners of `tris`. */
    cornersOf(tris: readonly number[]): Vec3[] {
        const stamp = this.nextStamp();
        const tri = this.fm.mesh.triangles;
        const out: Vec3[] = [];
        for (const t of tris) {
            for (let k = 0; k < 3; k++) {
                const v = tri[3 * t + k];
                if (this.vertexStamp[v] === stamp) continue;
                this.vertexStamp[v] = stamp;
                out.push(vertex(this.fm.mesh, v));
            }
        }
        return out;
    }

    /** Every corner of `tris` with the area-weighted mean normal of the triangles round it. */
    cornerNormals(tris: readonly number[]): { feet: Vec3[]; normals: Vec3[] } {
        const sum = new Map<number, [number, number, number]>();
        const tri = this.fm.mesh.triangles;
        for (const t of tris) {
            if (this.isSliver(t)) continue;
            const n = this.normal(t);
            const w = this.area(t);
            for (let k = 0; k < 3; k++) {
                const v = tri[3 * t + k];
                const s = sum.get(v);
                if (s === undefined) sum.set(v, [n[0] * w, n[1] * w, n[2] * w]);
                else for (let j = 0; j < 3; j++) s[j] += n[j] * w;
            }
        }
        const feet: Vec3[] = [];
        const normals: Vec3[] = [];
        for (const v of [...sum.keys()].sort((a, b) => a - b)) {
            const s = sum.get(v)!;
            const l = Math.hypot(s[0], s[1], s[2]);
            if (!(l > 1e-12)) continue;
            feet.push(vertex(this.fm.mesh, v));
            normals.push([s[0] / l, s[1] / l, s[2] / l]);
        }
        return { feet, normals };
    }

    sample(tris: readonly number[]): Sample {
        return {
            tris,
            pts: this.cornersOf(tris),
            normals: tris.filter((t) => !this.isSliver(t)).map((t) => this.normal(t)),
        };
    }

    fit(tris: readonly number[], kind: Kind): Surface | undefined {
        return this.fitSample(this.sample(tris), kind);
    }

    fitSample(s: Sample, kind: Kind): Surface | undefined {
        const accept = this.tol.distance;
        switch (kind) {
            case "plane":
                return fitPlane(s.pts);
            case "cylinder":
                return fitCylinder(s.pts, s.normals, accept);
            case "sphere":
                return fitSphere(s.pts);
            case "cone": {
                s.corners ??= this.cornerNormals(s.tris);
                return fitCone(s.pts, s.corners.feet, s.corners.normals, accept);
            }
            case "torus": {
                s.corners ??= this.cornerNormals(s.tris);
                return fitTorus(s.pts, s.corners.feet, s.corners.normals, accept);
            }
        }
    }

    /**
     * Grow from `seed` over every unowned neighbour, not across a sharp edge, that lies on the
     * surface, refitting it to the whole region each time the region doubles — IN ROUNDS: after each
     * the surface is refitted and every neighbour turned down gets another look (a short arc of a few
     * noisy corners puts a cylinder's axis off, and the growth stopped at 11 triangles of a wall's
     * 90). Undefined when the seed itself does not lie on the surface.
     */
    grow(
        seed: number,
        start: Surface,
        kind: Kind,
        owner: Int32Array,
    ): { tris: number[]; surface: Surface } | undefined {
        if (!this.fits(seed, start)) return undefined;
        let s = start;
        const member = this.nextStamp();
        const tried = member;
        this.memberStamp[seed] = member;
        this.triedStamp[seed] = tried;
        const inside = { list: [seed] };
        let queue = [seed];
        let refitAt = 8;
        for (let round = 0; round < 4; round++) {
            const before = inside.list.length;
            for (let i = 0; i < queue.length; i++) {
                const t = queue[i];
                if (this.memberStamp[t] !== member) continue; // left at a refit
                for (let k = 0; k < 3; k++) {
                    const u = this.neighbour(t, k);
                    if (u < 0 || owner[u] !== NONE || this.triedStamp[u] === tried) continue;
                    if (this.sharp(t, u) || !this.fits(u, s)) continue;
                    this.triedStamp[u] = tried;
                    this.memberStamp[u] = member;
                    inside.list.push(u);
                    queue.push(u);
                    if (inside.list.length >= refitAt) {
                        s = this.refit(inside, member, seed, kind) ?? s;
                        refitAt *= 2;
                    }
                }
            }
            s = this.refit(inside, member, seed, kind) ?? s;
            if (inside.list.length <= before) break;
            queue = [...inside.list];
        }
        return { tris: inside.list, surface: s };
    }

    /**
     * The surface refitted to the whole region. A triangle taken early, on a rougher guess, may not
     * lie on the better surface (a rounding took a triangle of each corner sphere and its radius came
     * out 2.0025 for 2): the members off the refit leave, if they are few and the seed is not among
     * them, and the rest is fitted once more.
     */
    private refit(inside: { list: number[] }, member: number, seed: number, kind: Kind): Surface | undefined {
        const f = this.fit(inside.list, kind);
        if (f === undefined) return undefined;
        const stay: number[] = [];
        const leave: number[] = [];
        for (const t of inside.list) (this.fits(t, f) ? stay : leave).push(t);
        if (leave.length === 0) return f;
        if (leave.length * MAY_LEAVE > inside.list.length || leave.includes(seed)) return undefined;
        const g = this.fit(stay, kind);
        if (g === undefined || !stay.every((t) => this.fits(t, g))) return undefined;
        for (const t of leave) this.memberStamp[t] = 0;
        inside.list = stay;
        return g;
    }

    private nextStamp(): number {
        this.stamp++;
        if (this.stamp > 2 ** 30) {
            this.stamp = 1;
            this.memberStamp.fill(0);
            this.triedStamp.fill(0);
            this.vertexStamp.fill(0);
        }
        return this.stamp;
    }
}

/** The kind of a surface, for refitting it (a free form never is: it stands as a plane would). */
export function kindOf(s: Primitive): Kind {
    return s.kind === "free" ? "plane" : s.kind;
}
