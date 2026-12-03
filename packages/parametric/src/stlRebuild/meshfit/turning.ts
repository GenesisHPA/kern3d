// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.
//
// Algorithm after QymCAD (QymIs Tech, AGPL-3.0), crates/qymcad-meshfit (regions/turning.rs).

import { cross, dot, length, sub, type Vec3 } from "../mesh";
import type { Primitive } from "../primitive";
import { profile } from "./fits";
import { type Grower, MERGE_FROM, NONE } from "./grower";
import type { Region } from "./split";

/** Two axes are one line when parallel to a thousandth of a radian and within ten distances. */
function sameLine(g: Grower, p: Vec3, b: Vec3, on: Vec3, a: Vec3): boolean {
    if (length(cross(b, a)) >= 1e-3) return false;
    const d = sub(p, on);
    const h = dot(d, a);
    return Math.hypot(d[0] - a[0] * h, d[1] - a[1] * h, d[2] - a[2] * h) < 10 * g.tol.distance;
}

/** The axes of the cylinders found, one per line, the widest cylinder's first. */
export function cylinderAxes(g: Grower, out: readonly Region[]): [Vec3, Vec3][] {
    const axes: [Vec3, Vec3][] = [];
    const cylinders = out
        .filter((r) => r.tris.length >= MERGE_FROM && r.surface?.kind === "cylinder")
        .sort((x, y) => y.tris.length - x.tris.length);
    for (const r of cylinders) {
        if (r.surface?.kind !== "cylinder") continue;
        const { point, axis } = r.surface;
        if (!axes.some(([q, b]) => sameLine(g, point, axis, q, b))) axes.push([point, axis]);
    }
    return axes;
}

/**
 * THE AXIS A SURFACE OF REVOLUTION SHARES WITH ITS NEIGHBOURS. A band a few triangles wide — a
 * chamfer on a rim, the flank of a ring thread — does not show its own axis: its normals barely part
 * along it, and a sphere through its two edges fits its corners as closely as the true cone does
 * (two coaxial circles always lie on one sphere). So the axes of the cylinders found are taken as
 * axes the regions around them may turn about: the family of an axis is flooded from its cylinders
 * through the regions that lie on a straight line about it, a sphere or torus member that does so
 * takes that straight surface, and neighbours of the family join where their union lies on one
 * straight line — a cone, a cylinder or a plane about the axis.
 */
export function coaxial(g: Grower, out: Region[], owner: Int32Array): void {
    for (const [on, a] of cylinderAxes(g, out)) {
        const family = axisFamily(
            g,
            out,
            owner,
            on,
            a,
            (tris) => straightAbout(g, tris, on, a) !== undefined,
        );
        for (const r of family) {
            const kind = out[r].surface?.kind;
            if (kind !== "sphere" && kind !== "torus") continue;
            const straight = straightAbout(g, out[r].tris, on, a);
            if (straight !== undefined) out[r].surface = straight;
        }
        joinFamily(g, out, owner, family, on, a);
    }
}

/** Neighbours of the family across edges that are not sharp joined, the widest first. */
function joinFamily(
    g: Grower,
    out: Region[],
    owner: Int32Array,
    family: Set<number>,
    on: Vec3,
    a: Vec3,
): void {
    for (;;) {
        let joined = false;
        const order = [...family]
            .filter((r) => out[r].tris.length > 0)
            .sort((x, y) => out[y].tris.length - out[x].tris.length || x - y);
        for (const ra of order) {
            more: for (;;) {
                if (out[ra].tris.length === 0) break;
                const near: number[] = [];
                for (const t of out[ra].tris)
                    for (let k = 0; k < 3; k++) {
                        const u = g.neighbour(t, k);
                        if (u < 0 || g.sharp(t, u)) continue;
                        const rb = owner[u];
                        if (rb !== ra && family.has(rb) && !near.includes(rb)) near.push(rb);
                    }
                for (const rb of near) {
                    const sa = out[ra].surface;
                    const asIs =
                        sa !== undefined && straightKind(sa) && out[rb].tris.every((t) => g.fits(t, sa));
                    const union = [...out[ra].tris, ...out[rb].tris];
                    const s = asIs ? sa : straightAbout(g, union, on, a);
                    if (s === undefined) continue;
                    for (const t of out[rb].tris) owner[t] = ra;
                    out[ra].tris = union;
                    out[ra].surface = s;
                    out[rb].tris = [];
                    out[rb].surface = undefined;
                    joined = true;
                    continue more;
                }
                break;
            }
        }
        if (!joined) break;
    }
}

/** The regions flooded from the cylinders on the axis, across any edge, through those `belongs` takes. */
function axisFamily(
    g: Grower,
    out: readonly Region[],
    owner: Int32Array,
    on: Vec3,
    a: Vec3,
    belongs: (tris: readonly number[]) => boolean,
): Set<number> {
    const family = new Set<number>();
    out.forEach((r, i) => {
        if (
            r.tris.length >= MERGE_FROM &&
            r.surface?.kind === "cylinder" &&
            sameLine(g, r.surface.point, r.surface.axis, on, a)
        )
            family.add(i);
    });
    const looked = new Set(family);
    const queue = [...family];
    for (let i = 0; i < queue.length; i++) {
        const next: number[] = [];
        for (const t of out[queue[i]].tris)
            for (let k = 0; k < 3; k++) {
                const u = g.neighbour(t, k);
                if (u < 0 || owner[u] === NONE) continue;
                const rb = owner[u];
                if (!looked.has(rb) && !next.includes(rb)) next.push(rb);
            }
        for (const rb of next) {
            looked.add(rb);
            if (belongs(out[rb].tris)) {
                family.add(rb);
                queue.push(rb);
            }
        }
    }
    return family;
}

/** Whether `s` is what a straight line about an axis gives: a cone, a cylinder or a plane. */
export function straightKind(s: Primitive): boolean {
    return s.kind === "cone" || s.kind === "cylinder" || s.kind === "plane";
}

/**
 * The cone, cylinder or plane about the axis through `on` along `a` the corners of `tris` lie on:
 * their (height, distance) points on one straight line, each within the distance; every triangle's
 * normal agreeing. A SLOPE THE REGION CANNOT SHOW IS NO SLOPE: a cylinder's wall line came out at
 * 1e-6 and stood as four cones opening from 1e7 mm below it.
 */
export function straightAbout(g: Grower, tris: readonly number[], on: Vec3, a: Vec3): Primitive | undefined {
    const zr = profile(g.cornersOf(tris), a, on);
    const n = zr.length;
    if (n < 3) return undefined;
    const mz = zr.reduce((s, x) => s + x[0], 0) / n;
    const mr = zr.reduce((s, x) => s + x[1], 0) / n;
    let [szz, szr, srr] = [0, 0, 0];
    for (const [z, r] of zr) {
        szz += (z - mz) ** 2;
        szr += (z - mz) * (r - mr);
        srr += (r - mr) ** 2;
    }
    const theta = 0.5 * Math.atan2(2 * szr, szz - srr);
    const [dz, dr] = [Math.cos(theta), Math.sin(theta)];
    const tol = g.tol.distance;
    if (zr.some(([z, r]) => Math.abs((z - mz) * dr - (r - mr) * dz) > tol)) return undefined;
    const zs = zr.reduce((m, [z]) => Math.max(m, Math.abs(z - mz)), 0);
    let s: Primitive;
    if (Math.abs(dr) * zs <= tol * Math.abs(dz)) {
        s = { kind: "cylinder", point: on, axis: a, radius: mr };
    } else if (Math.abs(dz) <= 1e-9 * Math.abs(dr)) {
        const p: Vec3 = [on[0] + a[0] * mz, on[1] + a[1] * mz, on[2] + a[2] * mz];
        s = { kind: "plane", normal: a, d: dot(a, p) };
    } else {
        const z0 = mz - (mr * dz) / dr;
        const into: Vec3 = mz > z0 ? a : [-a[0], -a[1], -a[2]];
        s = {
            kind: "cone",
            apex: [on[0] + a[0] * z0, on[1] + a[1] * z0, on[2] + a[2] * z0],
            axis: into,
            angle: Math.atan(Math.abs(dr / dz)),
        };
    }
    return tris.every((t) => g.fits(t, s)) ? s : undefined;
}
