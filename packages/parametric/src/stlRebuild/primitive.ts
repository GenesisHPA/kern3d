// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { cross, dot, normalize, sub, type Vec3 } from "./mesh";

/**
 * The surfaces a CAD model's faces are made of — plane, cylinder, cone, sphere, torus — as plain
 * numbers, with the distance of a point from each and its normal: what the segmentation
 * (`segment.ts`, `meshfit/`) fits to an STL's vertices and the exact-surface body builds faces on.
 */
export type Primitive =
    | { readonly kind: "plane"; readonly normal: Vec3; readonly d: number }
    | { readonly kind: "cylinder"; readonly axis: Vec3; readonly point: Vec3; readonly radius: number }
    /** `axis` points from the apex into the cone; `angle` is the half-angle, radians. */
    | { readonly kind: "cone"; readonly axis: Vec3; readonly apex: Vec3; readonly angle: number }
    | { readonly kind: "sphere"; readonly center: Vec3; readonly radius: number }
    | {
          readonly kind: "torus";
          readonly axis: Vec3;
          readonly center: Vec3;
          readonly major: number;
          readonly minor: number;
      }
    | { readonly kind: "free" };

/** Signed distance of `p` from the primitive (outside the material's side is not implied). */
export function primitiveDistance(prim: Primitive, p: Vec3): number {
    switch (prim.kind) {
        case "plane":
            return dot(prim.normal, p) - prim.d;
        case "cylinder": {
            const d = sub(p, prim.point);
            const h = dot(d, prim.axis);
            return (
                Math.hypot(d[0] - h * prim.axis[0], d[1] - h * prim.axis[1], d[2] - h * prim.axis[2]) -
                prim.radius
            );
        }
        case "cone": {
            const d = sub(p, prim.apex);
            const h = dot(d, prim.axis);
            const rho = Math.hypot(d[0] - h * prim.axis[0], d[1] - h * prim.axis[1], d[2] - h * prim.axis[2]);
            return rho * Math.cos(prim.angle) - h * Math.sin(prim.angle);
        }
        case "sphere":
            return (
                Math.hypot(p[0] - prim.center[0], p[1] - prim.center[1], p[2] - prim.center[2]) - prim.radius
            );
        case "torus": {
            const d = sub(p, prim.center);
            const h = dot(d, prim.axis);
            const rho = Math.hypot(d[0] - h * prim.axis[0], d[1] - h * prim.axis[1], d[2] - h * prim.axis[2]);
            return Math.hypot(rho - prim.major, h) - prim.minor;
        }
        case "free":
            return 0;
    }
}

/** Two unit vectors square to `a` and to each other. */
export function basis(a: Vec3): [Vec3, Vec3] {
    const e1 = normalize(Math.abs(a[0]) < 0.9 ? cross(a, [1, 0, 0]) : cross(a, [0, 1, 0]));
    return [e1, cross(a, e1)];
}

/** Solves the small dense system `m x = b` (Gauss, partial pivoting); undefined when singular. */
export function solve(m: number[][], b: number[]): number[] | undefined {
    const n = b.length;
    const a = m.map((row, i) => [...row, b[i]]);
    for (let c = 0; c < n; c++) {
        let p = c;
        for (let r = c + 1; r < n; r++) if (Math.abs(a[r][c]) > Math.abs(a[p][c])) p = r;
        if (!(Math.abs(a[p][c]) > 1e-300)) return undefined;
        [a[c], a[p]] = [a[p], a[c]];
        for (let r = c + 1; r < n; r++) {
            const f = a[r][c] / a[c][c];
            for (let k = c; k <= n; k++) a[r][k] -= f * a[c][k];
        }
    }
    const x = new Array<number>(n).fill(0);
    for (let r = n - 1; r >= 0; r--) {
        let s = a[r][n];
        for (let k = r + 1; k < n; k++) s -= a[r][k] * x[k];
        x[r] = s / a[r][r];
    }
    return x.every(Number.isFinite) ? x : undefined;
}

/** The primitive's unit normal at (or nearest) `p`, away from its axis or centre (sign is not the material's). */
export function surfaceNormal(prim: Primitive, p: Vec3): Vec3 {
    switch (prim.kind) {
        case "plane":
            return prim.normal;
        case "cylinder": {
            const d = sub(p, prim.point);
            const h = dot(d, prim.axis);
            return normalize([d[0] - h * prim.axis[0], d[1] - h * prim.axis[1], d[2] - h * prim.axis[2]]);
        }
        case "cone": {
            const d = sub(p, prim.apex);
            const h = dot(d, prim.axis);
            const radial = normalize([
                d[0] - h * prim.axis[0],
                d[1] - h * prim.axis[1],
                d[2] - h * prim.axis[2],
            ]);
            const c = Math.cos(prim.angle);
            const s = Math.sin(prim.angle);
            return normalize([
                radial[0] * c - prim.axis[0] * s,
                radial[1] * c - prim.axis[1] * s,
                radial[2] * c - prim.axis[2] * s,
            ]);
        }
        case "sphere":
            return normalize(sub(p, prim.center));
        case "torus": {
            const d = sub(p, prim.center);
            const h = dot(d, prim.axis);
            const radial = normalize([
                d[0] - h * prim.axis[0],
                d[1] - h * prim.axis[1],
                d[2] - h * prim.axis[2],
            ]);
            const ring: Vec3 = [
                prim.center[0] + radial[0] * prim.major,
                prim.center[1] + radial[1] * prim.major,
                prim.center[2] + radial[2] * prim.major,
            ];
            return normalize(sub(p, ring));
        }
        case "free":
            return [0, 0, 1];
    }
}

/** Eigenvalues and vectors of a symmetric n × n matrix (cyclic Jacobi), smallest first. */
export function jacobiEigen(m: readonly (readonly number[])[]): { values: number[]; vectors: number[][] } {
    const n = m.length;
    const a = m.map((row) => [...row]);
    const v: number[][] = Array.from({ length: n }, (_, i) =>
        Array.from({ length: n }, (_, j) => (i === j ? 1 : 0)),
    );
    for (let sweep = 0; sweep < 60; sweep++) {
        let off = 0;
        let diag = 0;
        for (let p = 0; p < n; p++) {
            diag += a[p][p] * a[p][p];
            for (let q = p + 1; q < n; q++) off += a[p][q] * a[p][q];
        }
        if (off <= 1e-30 * Math.max(diag, 1e-300)) break;
        for (let p = 0; p < n; p++) {
            for (let q = p + 1; q < n; q++) {
                if (Math.abs(a[p][q]) < 1e-300) continue;
                const theta = (a[q][q] - a[p][p]) / (2 * a[p][q]);
                const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
                const c = 1 / Math.sqrt(t * t + 1);
                const s = t * c;
                for (let k = 0; k < n; k++) {
                    const akp = a[k][p];
                    const akq = a[k][q];
                    a[k][p] = c * akp - s * akq;
                    a[k][q] = s * akp + c * akq;
                }
                for (let k = 0; k < n; k++) {
                    const apk = a[p][k];
                    const aqk = a[q][k];
                    a[p][k] = c * apk - s * aqk;
                    a[q][k] = s * apk + c * aqk;
                }
                for (let k = 0; k < n; k++) {
                    const vkp = v[k][p];
                    const vkq = v[k][q];
                    v[k][p] = c * vkp - s * vkq;
                    v[k][q] = s * vkp + c * vkq;
                }
            }
        }
    }
    const order = [...Array(n).keys()].sort((i, j) => a[i][i] - a[j][j]);
    return { values: order.map((i) => a[i][i]), vectors: order.map((i) => v.map((row) => row[i])) };
}
