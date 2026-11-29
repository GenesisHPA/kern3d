// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { type FaceMeshData, XYZ } from "@chili3d/core";

/**
 * Plain triangle meshes for the Move/Copy manipulator — arrows, rings, the centre ball — built
 * in TypeScript rather than by the kernel: they are redrawn on every drag step and zoom, and
 * a kernel call per frame (and a wasm shape to free) buys nothing for a handle.
 */

/** Two unit vectors perpendicular to `axis` and to each other. */
export function perpendicularBasis(axis: XYZ): [XYZ, XYZ] {
    const helper = Math.abs(axis.z) < 0.9 ? XYZ.unitZ : XYZ.unitX;
    const u = axis.cross(helper).normalize()!;
    const v = axis.cross(u).normalize()!;
    return [u, v];
}

class MeshBuilder {
    readonly position: number[] = [];
    readonly normal: number[] = [];
    readonly index: number[] = [];

    vertex(p: XYZ, n: XYZ): number {
        this.position.push(p.x, p.y, p.z);
        this.normal.push(n.x, n.y, n.z);
        return this.position.length / 3 - 1;
    }

    quad(a: number, b: number, c: number, d: number): void {
        this.index.push(a, b, c, a, c, d);
    }

    build(color: number): FaceMeshData {
        return {
            position: new Float32Array(this.position),
            normal: new Float32Array(this.normal),
            index: new Uint32Array(this.index),
            uv: new Float32Array((this.position.length / 3) * 2),
            groups: [],
            range: [],
            color,
        };
    }
}

const SEGMENTS = 20;

/**
 * A solid arrow from `start` along `direction`: a shaft of `shaftRadius`, then a cone head
 * `headLength` long and `headRadius` wide, `length` in all.
 */
export function arrowMesh(
    start: XYZ,
    direction: XYZ,
    length: number,
    shaftRadius: number,
    headRadius: number,
    headLength: number,
    color: number,
): FaceMeshData {
    const [u, v] = perpendicularBasis(direction);
    const b = new MeshBuilder();
    const shaftEnd = start.add(direction.multiply(length - headLength));
    const tip = start.add(direction.multiply(length));
    const ring = (center: XYZ, radius: number, normalOf: (radial: XYZ) => XYZ) => {
        const ids: number[] = [];
        for (let i = 0; i <= SEGMENTS; i++) {
            const t = (i / SEGMENTS) * Math.PI * 2;
            const radial = u.multiply(Math.cos(t)).add(v.multiply(Math.sin(t)));
            ids.push(b.vertex(center.add(radial.multiply(radius)), normalOf(radial)));
        }
        return ids;
    };
    const tube0 = ring(start, shaftRadius, (r) => r);
    const tube1 = ring(shaftEnd, shaftRadius, (r) => r);
    const slope = headRadius / headLength;
    const coneNormal = (r: XYZ) => r.add(direction.multiply(slope)).normalize()!;
    const cone0 = ring(shaftEnd, headRadius, coneNormal);
    const cone1 = ring(tip, 0, coneNormal);
    const back = ring(shaftEnd, headRadius, () => direction.reverse());
    const center = b.vertex(shaftEnd, direction.reverse());
    for (let i = 0; i < SEGMENTS; i++) {
        b.quad(tube0[i], tube0[i + 1], tube1[i + 1], tube1[i]);
        b.quad(cone0[i], cone0[i + 1], cone1[i + 1], cone1[i]);
        b.index.push(center, back[i + 1], back[i]);
    }
    return b.build(color);
}

/** A ring (torus) of radius `radius` and tube radius `tube` about `axis` through `center`. */
export function ringMesh(center: XYZ, axis: XYZ, radius: number, tube: number, color: number): FaceMeshData {
    const [u, v] = perpendicularBasis(axis);
    const b = new MeshBuilder();
    const around = 64;
    const across = 8;
    const ids: number[][] = [];
    for (let i = 0; i <= around; i++) {
        const t = (i / around) * Math.PI * 2;
        const radial = u.multiply(Math.cos(t)).add(v.multiply(Math.sin(t)));
        const row: number[] = [];
        for (let j = 0; j <= across; j++) {
            const s = (j / across) * Math.PI * 2;
            const n = radial.multiply(Math.cos(s)).add(axis.multiply(Math.sin(s)));
            row.push(b.vertex(center.add(radial.multiply(radius)).add(n.multiply(tube)), n));
        }
        ids.push(row);
    }
    for (let i = 0; i < around; i++) {
        for (let j = 0; j < across; j++) b.quad(ids[i][j], ids[i + 1][j], ids[i + 1][j + 1], ids[i][j + 1]);
    }
    return b.build(color);
}

/** A ball of `radius` at `center` — the free-move handle. */
export function ballMesh(center: XYZ, radius: number, color: number): FaceMeshData {
    const b = new MeshBuilder();
    const rows = 10;
    const cols = 16;
    const ids: number[][] = [];
    for (let i = 0; i <= rows; i++) {
        const phi = (i / rows) * Math.PI;
        const row: number[] = [];
        for (let j = 0; j <= cols; j++) {
            const theta = (j / cols) * Math.PI * 2;
            const n = new XYZ({
                x: Math.sin(phi) * Math.cos(theta),
                y: Math.sin(phi) * Math.sin(theta),
                z: Math.cos(phi),
            });
            row.push(b.vertex(center.add(n.multiply(radius)), n));
        }
        ids.push(row);
    }
    for (let i = 0; i < rows; i++) {
        for (let j = 0; j < cols; j++) b.quad(ids[i][j], ids[i + 1][j], ids[i + 1][j + 1], ids[i][j + 1]);
    }
    return b.build(color);
}

/** `count` points around the ring, for the screen-space hit test. */
export function ringPoints(center: XYZ, axis: XYZ, radius: number, count = 48): XYZ[] {
    const [u, v] = perpendicularBasis(axis);
    const points: XYZ[] = [];
    for (let i = 0; i <= count; i++) {
        const t = (i / count) * Math.PI * 2;
        points.push(center.add(u.multiply(Math.cos(t) * radius)).add(v.multiply(Math.sin(t) * radius)));
    }
    return points;
}
