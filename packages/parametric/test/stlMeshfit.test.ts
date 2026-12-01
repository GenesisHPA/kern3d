// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { describe, expect, test } from "@rstest/core";
import { type TriMesh, weldTriangles } from "../src/stlRebuild/mesh";
import { chordDeflection, meshTolerance, prepareMesh } from "../src/stlRebuild/meshfit/prep";
import { type Region, regionsOf } from "../src/stlRebuild/meshfit/split";
import { primitiveDistance } from "../src/stlRebuild/primitive";

type P2 = [number, number];
type P3 = [number, number, number];

/** A quad strip between two rings of points (same count), closed round, the material to the left. */
function band(soup: number[], lower: readonly P3[], upper: readonly P3[]): void {
    const n = lower.length;
    for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        soup.push(...lower[i], ...lower[j], ...upper[j]);
        soup.push(...lower[i], ...upper[j], ...upper[i]);
    }
}

/**
 * A box of half sizes (a, b, c) grown by `r` — every edge rounded tangent, every corner a sphere —
 * cut in rings: per rounded corner of a ring `k` facets, `m` rings over each rounding. Every vertex
 * lies on the true surface: 6 planes, 12 cylinders, 8 spheres.
 */
function roundedBar(a: number, b: number, c: number, r: number, k: number, m: number): number[] {
    const ring = (z: number, rho: number): P3[] => {
        const out: P3[] = [];
        const corners: [number, number, number][] = [
            [a, b, 0],
            [-a, b, Math.PI / 2],
            [-a, -b, Math.PI],
            [a, -b, (3 * Math.PI) / 2],
        ];
        for (const [x, y, start] of corners)
            for (let s = 0; s <= k; s++) {
                const t = start + ((Math.PI / 2) * s) / k;
                out.push([x + rho * Math.cos(t), y + rho * Math.sin(t), z]);
            }
        return out;
    };
    const rings: P3[][] = [];
    for (let i = 0; i <= m; i++) {
        const beta = -Math.PI / 2 + ((Math.PI / 2) * i) / m;
        rings.push(ring(-c + r * Math.sin(beta), r * Math.cos(beta)));
    }
    for (let i = 0; i <= m; i++) {
        const beta = ((Math.PI / 2) * i) / m;
        rings.push(ring(c + r * Math.sin(beta), r * Math.cos(beta)));
    }
    const soup: number[] = [];
    for (let i = 0; i + 1 < rings.length; i++) band(soup, rings[i], rings[i + 1]);
    // the flat caps: the top ring has shrunk to the rectangle (a, b)
    soup.push(a, b, c + r, -a, b, c + r, -a, -b, c + r);
    soup.push(a, b, c + r, -a, -b, c + r, a, -b, c + r);
    soup.push(a, b, -c - r, -a, -b, -c - r, -a, b, -c - r);
    soup.push(a, b, -c - r, a, -b, -c - r, -a, -b, -c - r);
    return soup;
}

/** A cylinder of radius `r` standing on z = 0, its top cut by a plane slanted at `deg` through (0, 0, h). */
function slantedCylinder(r: number, h: number, deg: number, n: number): number[] {
    const tan = Math.tan((deg * Math.PI) / 180);
    const lower: P3[] = [];
    const upper: P3[] = [];
    for (let i = 0; i < n; i++) {
        const t = (2 * Math.PI * i) / n;
        const [x, y] = [r * Math.cos(t), r * Math.sin(t)];
        lower.push([x, y, 0]);
        upper.push([x, y, h + tan * x]);
    }
    const soup: number[] = [];
    band(soup, lower, upper);
    for (let i = 1; i + 1 < n; i++) {
        soup.push(...upper[0], ...upper[i], ...upper[i + 1]);
        soup.push(...lower[0], ...lower[i + 1], ...lower[i]);
    }
    return soup;
}

/** A closed profile (ρ, z) revolved `n` times about z, counter-clockwise in (ρ, z) = outward normals. */
function revolveClosed(profile: readonly P2[], n: number): number[] {
    const rings: P3[][] = profile.map(([rho, z]) =>
        Array.from({ length: n }, (_, i) => {
            const t = (2 * Math.PI * i) / n;
            return [rho * Math.cos(t), rho * Math.sin(t), z] as P3;
        }),
    );
    const soup: number[] = [];
    for (let j = 0; j < rings.length; j++) band(soup, rings[(j + 1) % rings.length], rings[j]);
    return soup;
}

/** An open profile from the axis to the axis, revolved (cone, washer with a chamfer…). */
function revolveOpen(profile: readonly P2[], n: number): number[] {
    const soup: number[] = [];
    const at = (p: P2, i: number): P3 => {
        const t = (2 * Math.PI * i) / n;
        return [p[0] * Math.cos(t), p[0] * Math.sin(t), p[1]];
    };
    for (let j = 0; j + 1 < profile.length; j++)
        for (let i = 0; i < n; i++) {
            const [a, b, c, d] = [
                at(profile[j], i),
                at(profile[j], i + 1),
                at(profile[j + 1], i + 1),
                at(profile[j + 1], i),
            ];
            soup.push(...a, ...d, ...c);
            soup.push(...a, ...c, ...b);
        }
    return soup;
}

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

    test("the chord deflection is read off the mesh", () => {
        // a cylinder of 10 in 48 facets sags by 10 (1 − cos 3.75°) = 0.0214 mm
        const mesh = weldTriangles(slantedCylinder(10, 20, 0, 48));
        const sag = chordDeflection(prepareMesh(mesh));
        expect(sag).toBeGreaterThan(0.0214 * 0.4);
        expect(sag).toBeLessThan(0.0214 * 1.6);
    });
});
