// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { HoleCut } from "./holes";
import {
    cross,
    dot,
    meshVolume,
    normalize,
    sub,
    type TriMesh,
    type Vec3,
    vertex,
    weldTriangles,
} from "./mesh";
import type { MeshInside } from "./meshInside";

/**
 * Side holes plugged before a part is sliced along its main axis.
 *
 * A round hole across the main axis (through the wall of a box sliced along its height) changes
 * every section it passes: the slabs then stack up into a staircase that only approximates the
 * circle — in a drawing the wall shows a «circle of steps» — and the exact hole cut after it
 * takes almost nothing off, so it is dropped. Plugged, the wall slices as the plain wall it is,
 * and the hole comes back as one cut of its exact circle along its own axis.
 *
 * Only a hole that opens into air at both ends, its two rims each flat, is plugged: its wall's
 * triangles are dropped and each rim closed by a fan to its centre. Anything else (a blind hole,
 * a counterbore, a hole meeting another) is left as it is.
 */
export interface PluggedMesh {
    readonly mesh: TriMesh;
    /** The holes plugged: cut back after the slabs, along their own axes. */
    readonly holes: readonly HoleCut[];
}

/** Holes within this of the main axis run along it: the slices see those themselves. */
const ACROSS = Math.cos((1 * Math.PI) / 180);

const edgeKey = (a: number, b: number) => (a < b ? `${a}_${b}` : `${b}_${a}`);

/**
 * The mesh with the holes across `axis` plugged (see above); undefined when none could be.
 * `inside` is the mesh's inside test (the hole's ends must open into air).
 */
export function plugSideHoles(
    mesh: TriMesh,
    holes: readonly HoleCut[],
    axis: Vec3,
    tol: number,
    inside: MeshInside,
): PluggedMesh | undefined {
    const across = holes.filter((h) => h.walls.length > 0 && Math.abs(dot(h.axis, axis)) < ACROSS);
    if (across.length === 0) return undefined;
    const t = mesh.triangles;
    const count = mesh.areas.length;
    // the triangles on each edge
    const byEdge = new Map<string, number[]>();
    for (let k = 0; k < count; k++)
        for (let e = 0; e < 3; e++) {
            const key = edgeKey(t[3 * k + e], t[3 * k + ((e + 1) % 3)]);
            const list = byEdge.get(key);
            if (list === undefined) byEdge.set(key, [k]);
            else list.push(k);
        }
    const removed = new Uint8Array(count);
    const caps: number[] = [];
    const plugged: HoleCut[] = [];
    /** The plugs' volume, from their rims. */
    let expected = 0;
    const flat = Math.max(tol * 10, 0.01);
    const probe = Math.max(tol * 4, 0.05);
    for (const hole of across) {
        const own = new Set<number>();
        for (const wall of hole.walls) for (const k of wall.triangles) own.add(k);
        if ([...own].some((k) => removed[k] === 1)) continue;
        // the rims: the wall's edges whose other triangle stays, in the wall's own direction
        const next = new Map<number, number>();
        let clean = true;
        for (const k of own) {
            for (let e = 0; e < 3 && clean; e++) {
                const a = t[3 * k + e];
                const b = t[3 * k + ((e + 1) % 3)];
                const others = (byEdge.get(edgeKey(a, b)) ?? []).filter((j) => j !== k);
                if (others.length !== 1) clean = false;
                else if (!own.has(others[0])) {
                    if (removed[others[0]] === 1 || next.has(a)) clean = false;
                    else next.set(a, b);
                }
            }
            if (!clean) break;
        }
        if (!clean || next.size < 6) continue;
        const loops: number[][] = [];
        const seen = new Set<number>();
        for (const start of next.keys()) {
            if (seen.has(start)) continue;
            const loop: number[] = [];
            let v: number | undefined = start;
            while (v !== undefined && !seen.has(v)) {
                seen.add(v);
                loop.push(v);
                v = next.get(v);
            }
            if (v !== start) {
                clean = false;
                break;
            }
            loops.push(loop);
        }
        if (!clean || loops.length !== 2 || loops.some((l) => l.length < 3)) continue;
        // each rim flat, and air past it
        const rims = loops.map((loop) => {
            const ps = loop.map((i) => vertex(mesh, i));
            const c: Vec3 = [
                ps.reduce((s, p) => s + p[0], 0) / ps.length,
                ps.reduce((s, p) => s + p[1], 0) / ps.length,
                ps.reduce((s, p) => s + p[2], 0) / ps.length,
            ];
            // Newell's normal
            let n: Vec3 = [0, 0, 0];
            for (let i = 0; i < ps.length; i++) {
                const p = sub(ps[i], c);
                const q = sub(ps[(i + 1) % ps.length], c);
                const x = cross(p, q);
                n = [n[0] + x[0], n[1] + x[1], n[2] + x[2]];
            }
            n = normalize(n);
            const off = Math.max(...ps.map((p) => Math.abs(dot(sub(p, c), n))));
            const r = ps.reduce((sum, p) => sum + Math.hypot(...sub(p, c)), 0) / ps.length;
            return { loop, c, off, r };
        });
        if (rims.some((r) => !(r.off <= flat))) continue;
        const mid: Vec3 = [
            (rims[0].c[0] + rims[1].c[0]) / 2,
            (rims[0].c[1] + rims[1].c[1]) / 2,
            (rims[0].c[2] + rims[1].c[2]) / 2,
        ];
        const open = rims.every((r) => {
            const d = normalize(sub(r.c, mid));
            const p = [r.c[0] + d[0] * probe, r.c[1] + d[1] * probe, r.c[2] + d[2] * probe];
            return inside.contains(p[0], p[1], p[2]) === false;
        });
        if (!open) continue;
        for (const k of own) removed[k] = 1;
        for (const r of rims) {
            for (let i = 0; i < r.loop.length; i++) {
                const a = vertex(mesh, r.loop[i]);
                const b = vertex(mesh, r.loop[(i + 1) % r.loop.length]);
                caps.push(...a, ...b, ...r.c);
            }
        }
        const [r0, r1] = [rims[0].r, rims[1].r];
        const span = Math.hypot(...sub(rims[0].c, rims[1].c));
        expected += (Math.PI * span * (r0 * r0 + r0 * r1 + r1 * r1)) / 3;
        plugged.push(hole);
    }
    if (plugged.length === 0) return undefined;
    const soup: number[] = [];
    for (let k = 0; k < count; k++) {
        if (removed[k] === 1) continue;
        for (let j = 0; j < 3; j++) soup.push(...vertex(mesh, t[3 * k + j]));
    }
    soup.push(...caps);
    const out = weldTriangles(soup);
    // the plugs add the holes' volume, give or take their facets: anything else went wrong
    const added = meshVolume(out) - meshVolume(mesh);
    if (!(Math.abs(added - expected) <= expected * 0.3 + tol)) return undefined;
    return { mesh: out, holes: plugged };
}
