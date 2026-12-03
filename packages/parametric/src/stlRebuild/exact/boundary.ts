// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.
//
// Algorithm after QymCAD (QymIs Tech, AGPL-3.0), crates/qymcad-meshfit (boundary.rs).

import type { TriMesh } from "../mesh";

/**
 * WHERE REGIONS MEET: the corners and the edges of the faces a mesh was split into.
 *
 * A side of a triangle whose neighbour lies in another region — or that has no neighbour — is a
 * side of a border, and the region on its left walks it along the triangle's winding. A region's
 * border sides link into loops by turning about the corner each ends in, through the region's own
 * triangles. Where the region across changes along a loop the loop passes a corner of the solid; a
 * loop along which it never changes is one closed edge (a washer's round edge). The corners stay
 * the mesh's own vertices: every face built on them meets its neighbours there exactly.
 */

/** No region: across a border the mesh leaves open. */
export const OPEN = -1;

export interface BoundaryEdge {
    /** The region on the left of the edge as its vertices run (seen from outside), and the one on its right, or `OPEN`. */
    readonly faces: [number, number];
    /** Whether the edge has corners at its ends; a closed edge runs round from its first vertex back to it. */
    readonly closed: boolean;
    /** The mesh vertices it runs through, in order (a closed edge does not repeat its first). */
    readonly verts: number[];
}

export interface Boundaries {
    readonly edges: BoundaryEdge[];
    /**
     * For every region its loops; a loop is its edges in order, each with whether the loop walks it
     * as its vertices run. The region lies on the left of every loop seen from outside.
     */
    readonly loops: [number, boolean][][][];
    /** Mesh vertices where three or more regions (or a region and an open border) meet. */
    readonly corners: Set<number>;
}

/** The corners and edges of the regions `regionOf` (per triangle, -1 for none) splits the mesh into. */
export function boundaries(
    mesh: TriMesh,
    neighbours: Int32Array,
    regionOf: Int32Array,
    regions: number,
): Boundaries {
    const n = mesh.areas.length;
    const tris = mesh.triangles;
    const across = (side: number): number => {
        const u = neighbours[side];
        return u < 0 ? OPEN : regionOf[u];
    };
    const owner = (side: number) => regionOf[Math.floor(side / 3)];
    const border = (side: number) => across(side) !== owner(side);
    const from = (side: number) => tris[side];
    const to = (side: number) => tris[3 * Math.floor(side / 3) + (((side % 3) + 1) % 3)];
    /** The side across `side`, running the other way; -1 where the mesh has no single neighbour. */
    const twin = (side: number): number => {
        const u = neighbours[side];
        if (u < 0) return -1;
        for (let j = 0; j < 3; j++)
            if (tris[3 * u + j] === to(side) && tris[3 * u + ((j + 1) % 3)] === from(side)) return 3 * u + j;
        return -1;
    };
    /** The next side of the same border: turned about the corner `side` ends in, through the region's triangles. */
    const next = (side: number): number => {
        let at = 3 * Math.floor(side / 3) + (((side % 3) + 1) % 3);
        for (let guard = 0; guard < 65536 && !border(at); guard++) {
            const tw = twin(at);
            if (tw < 0) break;
            at = 3 * Math.floor(tw / 3) + (((tw % 3) + 1) % 3);
        }
        return at;
    };
    const seen = new Uint8Array(3 * n);
    const walks: number[][][] = Array.from({ length: regions }, () => []);
    for (let side = 0; side < 3 * n; side++) {
        if (seen[side] || owner(side) < 0 || !border(side)) continue;
        const sides: number[] = [];
        let s = side;
        while (!seen[s]) {
            seen[s] = 1;
            sides.push(s);
            s = next(s);
        }
        walks[owner(side)].push(sides);
    }
    const corners = new Set<number>();
    for (const loops of walks)
        for (const sides of loops) {
            const m = sides.length;
            for (let i = 0; i < m; i++)
                if (across(sides[(i + m - 1) % m]) !== across(sides[i])) corners.add(from(sides[i]));
        }
    return { ...cutIntoEdges(walks, corners, { across, from, to, twin, owner }), corners };
}

interface SideOps {
    across(side: number): number;
    from(side: number): number;
    to(side: number): number;
    twin(side: number): number;
    owner(side: number): number;
}

/** Every loop cut at the corners it passes; a run walked back by the region across is the same edge. */
function cutIntoEdges(walks: number[][][], corners: Set<number>, ops: SideOps): Omit<Boundaries, "corners"> {
    const edgeOf = new Map<number, [number, boolean]>();
    const edges: BoundaryEdge[] = [];
    const loops: [number, boolean][][][] = walks.map(() => []);
    walks.forEach((regionWalks, r) => {
        for (const sides of regionWalks) {
            const m = sides.length;
            const cuts: number[] = [];
            for (let i = 0; i < m; i++) if (corners.has(ops.from(sides[i]))) cuts.push(i);
            const runs: number[][] =
                cuts.length === 0
                    ? [sides]
                    : cuts.map((a, c) => {
                          const z = cuts[(c + 1) % cuts.length];
                          const len = (z + m - a) % m || m;
                          return Array.from({ length: len }, (_, j) => sides[(a + j) % m]);
                      });
            const walk: [number, boolean][] = [];
            for (const run of runs) {
                const tw = ops.twin(run[0]);
                const known = tw < 0 ? undefined : edgeOf.get(tw);
                if (known !== undefined) {
                    walk.push([known[0], !known[1]]);
                    continue;
                }
                const e = edges.length;
                const verts = run.map((s) => ops.from(s));
                if (cuts.length > 0) verts.push(ops.to(run[run.length - 1]));
                edges.push({ faces: [r, ops.across(run[0])], closed: cuts.length === 0, verts });
                for (const s of run) edgeOf.set(s, [e, true]);
                walk.push([e, true]);
            }
            loops[r].push(walk);
        }
    });
    return { edges, loops };
}
