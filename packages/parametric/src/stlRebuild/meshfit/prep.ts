// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.
//
// Algorithm after QymCAD (QymIs Tech, AGPL-3.0), crates/qymcad-meshfit (prep.rs, regions/surfaces.rs).

import { cross, dot, length, sub, type TriMesh, type Vec3, vertex } from "../mesh";

/**
 * A welded mesh made ready for growing regions: the triangle across every side, and which
 * triangles are slivers whose normal means nothing.
 */
export interface FitMesh {
    readonly mesh: TriMesh;
    /**
     * For triangle `t`, `neighbours[3t + k]` is the triangle across its side from corner `k` to
     * corner `k + 1`, or -1 where the side has no single partner (a border, or an edge three or
     * more triangles share: which two belong together the mesh does not say).
     */
    readonly neighbours: Int32Array;
    /** 1 for a triangle whose height over its longest side is under the weld distance. */
    readonly sliver: Uint8Array;
    /** Bounding-box diagonal, mm. */
    readonly diagonal: number;
    /** The largest |coordinate|, mm: what the file's number precision is relative to. */
    readonly reach: number;
}

/** How strictly a region is grown. */
export interface FitTolerance {
    /** How far a corner may lie from the surface, mm. */
    readonly distance: number;
    /** How far a triangle's normal may turn from the surface's, degrees — a guard against a fold. */
    readonly angleDeg: number;
    /** An edge sharper than this, degrees, is never crossed. */
    readonly sharpDeg: number;
}

/** The mesh with its neighbours and slivers found. */
export function prepareMesh(mesh: TriMesh): FitMesh {
    const t = mesh.triangles;
    const n = mesh.areas.length;
    const nv = mesh.positions.length / 3;
    const sides = new Map<number, number[]>();
    for (let k = 0; k < n; k++) {
        for (let e = 0; e < 3; e++) {
            const a = t[3 * k + e];
            const b = t[3 * k + ((e + 1) % 3)];
            const id = a < b ? a * nv + b : b * nv + a;
            const list = sides.get(id);
            if (list === undefined) sides.set(id, [3 * k + e]);
            else list.push(3 * k + e);
        }
    }
    const neighbours = new Int32Array(3 * n).fill(-1);
    for (const list of sides.values()) {
        if (list.length !== 2) continue;
        neighbours[list[0]] = Math.floor(list[1] / 3);
        neighbours[list[1]] = Math.floor(list[0] / 3);
    }
    let reach = 0;
    for (const x of mesh.positions) reach = Math.max(reach, Math.abs(x));
    const diagonal = mesh.size;
    const weld = Math.max(diagonal * 1e-6, 1e-9);
    const sliver = new Uint8Array(n);
    for (let k = 0; k < n; k++) {
        const [a, b, c] = [vertex(mesh, t[3 * k]), vertex(mesh, t[3 * k + 1]), vertex(mesh, t[3 * k + 2])];
        const longest = Math.max(length(sub(b, a)), length(sub(c, b)), length(sub(a, c)));
        if (!(2 * mesh.areas[k] >= weld * longest)) sliver[k] = 1;
    }
    return { mesh, neighbours, sliver, diagonal, reach };
}

/**
 * The tolerance a mesh itself gives, times `factor` (1 for a mesh exported by a CAD program, 10–100
 * for a scan): a hundred-thousandth of the diagonal — 0.00046 mm on a 46 mm bar. A CAD exporter
 * puts its corners on the surface to the last digit and a text STL rounds them to six, so this is
 * room enough for both; it is not wider because tangent neighbours come close (on a bar with
 * rounded edges a corner sphere's triangles lie 0.0025 mm off the rounding's cylinder, and a
 * ten-thousandth of the diagonal let them in). Never under the step of a 32-bit float at the
 * part's largest coordinate, four times over — the precision a binary STL stores. The normal may
 * turn 10° — a guard against a folded triangle, not what tells faces apart: the distance does
 * that (at 2° the big skewed triangles along a cone's base stood apart as 32 regions).
 */
export function meshTolerance(fm: FitMesh, factor = 1): FitTolerance {
    const floor = 4 * fm.reach * 2 ** -23;
    const distance = Math.max(fm.diagonal * 1e-5, floor, 1e-7) * (factor > 0 ? factor : 1);
    return { distance, angleDeg: 10, sharpDeg: 30 };
}

/**
 * How far a triangle stands from the surface it was cut from — the chord deflection the mesh was
 * made with, read off the mesh. Two smooth neighbours whose normals turn by θ over the distance c
 * across their fold lie on a curve of radius about c/θ, and a chord across it sags by about c·θ/8;
 * a tessellation holds that sag under its deflection and reaches it where the curve is widest, so
 * the estimate is the sag the widest-curved twentieth of the mesh reaches. Edges sharper than
 * `sharpDeg` are corners of the part and do not count. Zero for a mesh with no smooth curve.
 */
export function chordDeflection(fm: FitMesh, sharpDeg = 30): number {
    const { mesh, neighbours } = fm;
    const t = mesh.triangles;
    const cosSharp = Math.cos((sharpDeg * Math.PI) / 180);
    const sags: number[] = [];
    const centroid = (k: number): Vec3 => {
        const [a, b, c] = [vertex(mesh, t[3 * k]), vertex(mesh, t[3 * k + 1]), vertex(mesh, t[3 * k + 2])];
        return [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3];
    };
    for (let k = 0; k < mesh.areas.length; k++) {
        for (let e = 0; e < 3; e++) {
            const u = neighbours[3 * k + e];
            if (u < k) continue;
            const c = normalDot(mesh, k, u);
            if (c < cosSharp || c > 1 - 1e-12) continue;
            const ea = vertex(mesh, t[3 * k + e]);
            const along = sub(vertex(mesh, t[3 * k + ((e + 1) % 3)]), ea);
            const l2 = Math.max(dot(along, along), 1e-300);
            const off = (q: Vec3) => {
                const w = sub(q, ea);
                const s = dot(w, along) / l2;
                return length([w[0] - s * along[0], w[1] - s * along[1], w[2] - s * along[2]]);
            };
            // a middle stands a third of its triangle's height off the side: the chords across the
            // fold run 1.5 times further than the middles do
            const across = off(centroid(k)) + off(centroid(u));
            sags.push((1.5 * across * Math.acos(Math.min(1, c))) / 8);
        }
    }
    if (sags.length === 0) return 0;
    sags.sort((a, b) => a - b);
    return sags[Math.min(sags.length - 1, Math.floor(sags.length * 0.95))];
}

function normalDot(mesh: TriMesh, a: number, b: number): number {
    const n = mesh.normals;
    return n[3 * a] * n[3 * b] + n[3 * a + 1] * n[3 * b + 1] + n[3 * a + 2] * n[3 * b + 2];
}

/** The unit normal of triangle `k` as a vector. */
export function triangleNormal(mesh: TriMesh, k: number): Vec3 {
    return [mesh.normals[3 * k], mesh.normals[3 * k + 1], mesh.normals[3 * k + 2]];
}

/** Twice the area vector of a triangle given by its corners. */
export function areaVector(a: Vec3, b: Vec3, c: Vec3): Vec3 {
    return cross(sub(b, a), sub(c, a));
}
