// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { describe, expect, test } from "@rstest/core";
import { boundaries, OPEN } from "../src/stlRebuild/exact/boundary";
import { edgeCurve } from "../src/stlRebuild/exact/curves";
import { conicPoles, polylinePoles } from "../src/stlRebuild/exact/edgePoles";
import { type Vec3, vertex, weldTriangles } from "../src/stlRebuild/mesh";
import { meshTolerance, prepareMesh } from "../src/stlRebuild/meshfit/prep";
import { regionsOf } from "../src/stlRebuild/meshfit/split";
import { slantedCylinder } from "./_stlShapes";

/** A box's 12 triangles, outward. */
function box(): number[] {
    const p = (x: number, y: number, z: number) => [x * 10, y * 6, z * 4];
    const quad = (a: number[], b: number[], c: number[], d: number[]) => [...a, ...b, ...c, ...a, ...c, ...d];
    return [
        ...quad(p(0, 0, 0), p(0, 1, 0), p(1, 1, 0), p(1, 0, 0)),
        ...quad(p(0, 0, 1), p(1, 0, 1), p(1, 1, 1), p(0, 1, 1)),
        ...quad(p(0, 0, 0), p(1, 0, 0), p(1, 0, 1), p(0, 0, 1)),
        ...quad(p(0, 1, 0), p(0, 1, 1), p(1, 1, 1), p(1, 1, 0)),
        ...quad(p(0, 0, 0), p(0, 0, 1), p(0, 1, 1), p(0, 1, 0)),
        ...quad(p(1, 0, 0), p(1, 1, 0), p(1, 1, 1), p(1, 0, 1)),
    ];
}

function split(soup: number[]) {
    const mesh = weldTriangles(soup);
    const fm = prepareMesh(mesh);
    const regions = regionsOf(fm, meshTolerance(fm));
    const regionOf = new Int32Array(mesh.areas.length).fill(-1);
    regions.forEach((r, i) => {
        for (const t of r.tris) regionOf[t] = i;
    });
    return { mesh, regions, bounds: boundaries(mesh, fm.neighbours, regionOf, regions.length) };
}

/** A rational quadratic B-spline (clamped, double inner knots) evaluated at `u` in piece units. */
function evaluate(poles: readonly Vec3[], weights: readonly number[], u: number): Vec3 {
    const pieces = (poles.length - 1) / 2;
    const i = Math.min(pieces - 1, Math.floor(u));
    const s = u - i;
    const b = [(1 - s) ** 2, 2 * s * (1 - s), s * s];
    const out = [0, 0, 0];
    let w = 0;
    for (let k = 0; k < 3; k++) {
        const wk = weights[2 * i + k] * b[k];
        w += wk;
        for (let j = 0; j < 3; j++) out[j] += poles[2 * i + k][j] * wk;
    }
    return [out[0] / w, out[1] / w, out[2] / w];
}

describe("exact-surface body: borders, curves, poles", () => {
    test("a box: six regions each bounded by one loop of four edges, twelve edges, eight corners", () => {
        const { regions, bounds } = split(box());
        expect(regions).toHaveLength(6);
        expect(bounds.edges).toHaveLength(12);
        expect(bounds.corners.size).toBe(8);
        for (const loops of bounds.loops) {
            expect(loops).toHaveLength(1);
            expect(loops[0]).toHaveLength(4);
        }
        // every edge parts two faces, and each face walks it once, the two of them opposite ways
        for (let e = 0; e < bounds.edges.length; e++) {
            const [a, b] = bounds.edges[e].faces;
            expect(a).not.toBe(OPEN);
            expect(b).not.toBe(OPEN);
            const walks = bounds.loops.flatMap((loops, r) =>
                loops
                    .flat()
                    .filter(([x]) => x === e)
                    .map(([, f]) => [r, f]),
            );
            expect(walks).toHaveLength(2);
            expect(walks[0][1]).not.toBe(walks[1][1]);
        }
    });

    test("a slanted cylinder: two closed edges, no corners; the rims a circle and an ellipse", () => {
        const { mesh, regions, bounds } = split(slantedCylinder(10, 20, 30, 48));
        expect(bounds.edges).toHaveLength(2);
        expect(bounds.corners.size).toBe(0);
        expect(bounds.edges.every((e) => e.closed)).toBe(true);
        const kinds = bounds.edges.map((e) => {
            const pts = e.verts.map((v) => vertex(mesh, v));
            const [a, b] = e.faces.map((f) => regions[f].surface);
            return edgeCurve(a, b, pts, true, 1e-4).kind;
        });
        expect(kinds.sort()).toEqual(["circle", "ellipse"]);
    });

    test("two planes meet in a line; a curve no line or circle holds stays points", () => {
        const a = { kind: "plane", normal: [0, 0, 1], d: 0 } as const;
        const b = { kind: "plane", normal: [1, 0, 0], d: 0 } as const;
        const line: Vec3[] = [
            [0, 0, 0],
            [0, 5, 0],
            [0, 10, 0],
        ];
        expect(edgeCurve(a, b, line, false, 1e-4).kind).toBe("line");
        const bent: Vec3[] = [
            [0, 0, 0],
            [0, 5, 1],
            [0, 10, 0],
        ];
        expect(edgeCurve(a, b, bent, false, 1e-4).kind).toBe("points");
    });

    test("an arc's rational poles run through its ends and stay on the circle between", () => {
        const circle = { kind: "circle", center: [1, 2, 3], axis: [0, 0, 1], radius: 5 } as const;
        const at = (deg: number): Vec3 => {
            const t = (deg * Math.PI) / 180;
            return [1 + 5 * Math.cos(t), 2 + 5 * Math.sin(t), 3];
        };
        const pts = [0, 40, 80, 120, 160, 200].map(at);
        const poles = conicPoles(circle, pts, false)!;
        expect(poles.degree).toBe(2);
        expect(poles.knots).toHaveLength(poles.poles.length + 3);
        expect(poles.poles[0]).toEqual(pts[0]);
        expect(poles.poles[poles.poles.length - 1]).toEqual(pts[pts.length - 1]);
        const pieces = (poles.poles.length - 1) / 2;
        for (let k = 0; k <= 20; k++) {
            const p = evaluate(poles.poles, poles.weights, (k / 20) * pieces);
            expect(Math.hypot(p[0] - 1, p[1] - 2)).toBeCloseTo(5, 9);
        }
    });

    test("a closed run of points is a degree-one spline back to its first", () => {
        const square: Vec3[] = [
            [0, 0, 0],
            [1, 0, 0],
            [1, 1, 0],
            [0, 1, 0],
        ];
        const p = polylinePoles(square, true)!;
        expect(p.poles).toHaveLength(5);
        expect(p.poles[4]).toEqual(square[0]);
        expect(p.knots).toEqual([0, 0, 1, 2, 3, 4, 4]);
    });
});
