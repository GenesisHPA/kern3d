// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { describe, expect, test } from "@rstest/core";
import { type TriMesh, weldTriangles } from "../src/stlRebuild/mesh";
import { chordDeflection, meshTolerance, prepareMesh } from "../src/stlRebuild/meshfit/prep";
import { type Region, regionsOf } from "../src/stlRebuild/meshfit/split";
import { primitiveDistance } from "../src/stlRebuild/primitive";

import { type P2, type P3, revolveClosed, revolveOpen, roundedBar, slantedCylinder } from "./_stlShapes";

function split(soup: number[]): { mesh: TriMesh; regions: Region[]; tol: number } {
    const mesh = weldTriangles(soup);
    const fm = prepareMesh(mesh);
    const tol = meshTolerance(fm);
    return { mesh, regions: regionsOf(fm, tol), tol: tol.distance };
}

const count = (regions: Region[], kind: string) => regions.filter((r) => r.surface?.kind === kind).length;

/** The largest distance of a region's vertices from its surface. */
function worst(mesh: TriMesh, r: Region): number {
    let e = 0;
    const s = r.surface;
    if (s === undefined || s.kind === "free") return 0;
    for (const t of r.tris)
        for (let k = 0; k < 3; k++) {
            const v = mesh.triangles[3 * t + k];
            const p: P3 = [mesh.positions[3 * v], mesh.positions[3 * v + 1], mesh.positions[3 * v + 2]];
            e = Math.max(e, Math.abs(primitiveDistance(s, p)));
        }
    return e;
}

describe("meshfit regions", () => {
    test("a bar with every edge rounded tangent: 6 planes, 12 cylinders, 8 corner spheres", () => {
        const { mesh, regions, tol } = split(roundedBar(20, 10, 6, 2, 6, 6));
        expect(count(regions, "plane")).toBe(6);
        expect(count(regions, "cylinder")).toBe(12);
        expect(count(regions, "sphere")).toBe(8);
        expect(regions).toHaveLength(26);
        for (const r of regions) expect(worst(mesh, r)).toBeLessThanOrEqual(tol);
        for (const r of regions.filter(
            (x) => x.surface?.kind === "cylinder" || x.surface?.kind === "sphere",
        )) {
            const s = r.surface!;
            if (s.kind !== "cylinder" && s.kind !== "sphere") throw new Error();
            expect(s.radius).toBeCloseTo(2, 5);
        }
    });

    test("the same bar as a binary STL stores it, 200 mm from the origin: still 26 faces", () => {
        const soup = roundedBar(20, 10, 6, 2, 6, 6).map((x, i) => Math.fround(x + (i % 3 === 0 ? 200 : 150)));
        const { regions } = split(soup);
        expect(count(regions, "plane")).toBe(6);
        expect(count(regions, "cylinder")).toBe(12);
        expect(count(regions, "sphere")).toBe(8);
    });

    test("a cylinder under a slanted cut: its wall one cylinder, two planes", () => {
        const { mesh, regions, tol } = split(slantedCylinder(10, 20, 30, 48));
        expect(count(regions, "cylinder")).toBe(1);
        expect(count(regions, "plane")).toBe(2);
        expect(regions).toHaveLength(3);
        const wall = regions.find((r) => r.surface?.kind === "cylinder")!;
        expect(worst(mesh, wall)).toBeLessThanOrEqual(tol);
        if (wall.surface?.kind !== "cylinder") throw new Error();
        expect(wall.surface.radius).toBeCloseTo(10, 6);
    });

    test("a torus in narrow bands comes together as one torus", () => {
        const profile: P2[] = Array.from({ length: 24 }, (_, i) => {
            const t = (2 * Math.PI * i) / 24;
            return [20 + 5 * Math.cos(t), 5 * Math.sin(t)];
        });
        const { mesh, regions, tol } = split(revolveClosed(profile, 64));
        expect(regions).toHaveLength(1);
        const s = regions[0].surface;
        if (s?.kind !== "torus") throw new Error(`a ${s?.kind}`);
        expect(s.major).toBeCloseTo(20, 5);
        expect(s.minor).toBeCloseTo(5, 5);
        expect(worst(mesh, regions[0])).toBeLessThanOrEqual(tol);
    });

    test("a frustum's side, one strip of rim-to-rim triangles, is its cone and not the sphere through its rims", () => {
        const { mesh, regions, tol } = split(
            revolveOpen(
                [
                    [0, 0],
                    [8, 0],
                    [4, 10],
                    [0, 10],
                ],
                40,
            ),
        );
        expect(regions).toHaveLength(3);
        const side = regions.find((r) => r.surface?.kind === "cone")!;
        if (side.surface?.kind !== "cone") throw new Error();
        expect(side.surface.angle).toBeCloseTo(Math.atan(0.4), 6);
        expect(worst(mesh, side)).toBeLessThanOrEqual(tol);
    });

    test("a washer with a chamfered rim: the chamfer is a cone about the hole's axis", () => {
        // outer wall r 12, chamfer 1 × 45° at the top, bore r 5, thickness 4
        const profile: P2[] = [
            [5, 0],
            [12, 0],
            [12, 3],
            [11, 4],
            [5, 4],
        ];
        const soup = revolveClosed(profile, 72);
        const { regions } = split(soup);
        expect(count(regions, "cone")).toBe(1);
        expect(count(regions, "cylinder")).toBe(2);
        expect(count(regions, "plane")).toBe(2);
    });

    test("the tolerance: a hundred-thousandth of the diagonal, never under float32's step, times the factor", () => {
        const near = prepareMesh(weldTriangles(slantedCylinder(10, 20, 0, 48)));
        expect(meshTolerance(near).distance).toBeCloseTo(near.diagonal * 1e-5, 12);
        expect(meshTolerance(near, 30).distance).toBeCloseTo(near.diagonal * 3e-4, 12);
        // a 1 mm part 5 m from the origin: the file's numbers are good to 4·5000·2⁻²³ mm only
        const far = prepareMesh(
            weldTriangles(slantedCylinder(0.5, 1, 0, 24).map((x, i) => (i % 3 === 0 ? x + 5000 : x))),
        );
        expect(meshTolerance(far).distance).toBeCloseTo(4 * far.reach * 2 ** -23, 12);
    });

    test("the chord deflection is read off the mesh", () => {
        // a cylinder of 10 in 48 facets sags by 10 (1 − cos 3.75°) = 0.0214 mm
        const mesh = weldTriangles(slantedCylinder(10, 20, 0, 48));
        const sag = chordDeflection(prepareMesh(mesh));
        expect(sag).toBeGreaterThan(0.0214 * 0.4);
        expect(sag).toBeLessThan(0.0214 * 1.6);
    });
});
