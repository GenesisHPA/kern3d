// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { appendFileSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type IEdge, type IFace, type IShape, Matrix4, Plane, ShapeTypes, XYZ } from "@chili3d/core";
import { initWasm, OccShapeConverter, ShapeFactory } from "@chili3d/wasm";
import { exactSurfaceBody } from "../src/stlRebuild/exact/exactBody";
import { surfaceFace } from "../src/stlRebuild/exact/faces";
import { meshVolume, weldTriangles } from "../src/stlRebuild/mesh";
import { trianglesOf } from "../src/stlRebuild/verify";
import { type P2, revolveClosed, revolveOpen, roundedBar, slantedCylinder } from "./_stlShapes";

const WASM_BINARY = readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../wasm/lib/chili-wasm.wasm"),
);

beforeAll(async () => {
    await initWasm({ wasmBinary: WASM_BINARY });
    for (const [name, value] of [
        ["shapeFactory", new ShapeFactory()],
        ["shapeConverter", new OccShapeConverter()],
    ] as const) {
        Object.defineProperty(globalThis, name, { value, writable: true, configurable: true });
    }
});

/** The kinds of the body's faces' surfaces, counted. */
function surfaceKinds(faces: IFace[]): Record<string, number> {
    const out: Record<string, number> = {};
    for (const f of faces) {
        const s = f.surface();
        const name = s.constructor.name.replace(/^Occ/, "");
        out[name] = (out[name] ?? 0) + 1;
        s.dispose();
    }
    return out;
}

describe("exact-surface body", () => {
    test("the kernel gives a face on every kind of surface", () => {
        const kinds = [
            surfaceFace({ kind: "plane", normal: [0, 0, 1], d: 2 }),
            surfaceFace({ kind: "cylinder", axis: [0, 0, 1], point: [1, 2, 3], radius: 4 }),
            surfaceFace({ kind: "cone", axis: [0, 0, 1], apex: [0, 0, 0], angle: 0.3 }),
            surfaceFace({ kind: "sphere", center: [1, 1, 1], radius: 3 }),
            surfaceFace({ kind: "torus", axis: [0, 0, 1], center: [0, 0, 0], major: 10, minor: 2 }),
        ];
        expect(kinds.every((f) => f !== undefined)).toBe(true);
        expect(surfaceKinds(kinds as IFace[])).toEqual({
            Plane: 1,
            CylindricalSurface: 1,
            ConicalSurface: 1,
            SphericalSurface: 1,
            ToroidalSurface: 1,
        });
    });

    test("a cylinder under a slanted cut: a closed solid of three exact faces", async () => {
        const report = await exactSurfaceBody(slantedCylinder(10, 20, 30, 48));
        expect(report.closed).toBe(true);
        expect(report.exactFaces).toBe(3);
        expect(report.meshTriangles).toBe(0);
        expect(report.exactShare).toBeCloseTo(1, 6);
        const shape = report.shape!;
        expect(shape.shapeType).toBe(ShapeTypes.solid);
        expect(shape.findSubShapes(ShapeTypes.face)).toHaveLength(3);
        // the exact volume: π r² h with the slanted top averaging to h
        // (to OCCT's integration of a body bounded by rational splines: a few 1e-4)
        expect(Math.abs(shape.volume() / (Math.PI * 100 * 20) - 1)).toBeLessThan(5e-4);
        expect(shape.checkShape()).toBe(true);
    });

    test("a rounded bar: 26 exact faces, a valid solid", async () => {
        const report = await exactSurfaceBody(roundedBar(20, 10, 6, 2, 6, 6));
        expect(report.closed).toBe(true);
        expect(report.exactFaces).toBe(26);
        expect(report.meshTriangles).toBe(0);
        const shape = report.shape!;
        expect(shape.shapeType).toBe(ShapeTypes.solid);
        expect(shape.checkShape()).toBe(true);
        // 40 × 20 × 12 grown by 2 all round: the box, its slabs, quarter cylinders and the ball
        const [a, b, c, r] = [40, 20, 12, 2];
        const exact =
            a * b * c +
            2 * r * (a * b + b * c + c * a) +
            Math.PI * r * r * (a + b + c) +
            (4 / 3) * Math.PI * r ** 3;
        expect(Math.abs(shape.volume() - exact) / exact).toBeLessThan(1e-4);
    });

    test("a washer with a chamfered rim: planes, cylinders and the cone, closed", async () => {
        const profile: P2[] = [
            [5, 0],
            [12, 0],
            [12, 3],
            [11, 4],
            [5, 4],
        ];
        const report = await exactSurfaceBody(revolveClosed(profile, 72));
        expect(report.closed).toBe(true);
        expect(report.exactFaces).toBe(5);
        expect(report.shape!.checkShape()).toBe(true);
    });

    test("a torus: one toroidal face", async () => {
        const profile: P2[] = Array.from({ length: 24 }, (_, i) => {
            const t = (2 * Math.PI * i) / 24;
            return [20 + 5 * Math.cos(t), 5 * Math.sin(t)];
        });
        const report = await exactSurfaceBody(revolveClosed(profile, 64));
        expect(report.exactFaces).toBe(1);
        expect(report.closed).toBe(true);
        expect(Math.abs(report.shape!.volume() / (2 * Math.PI ** 2 * 20 * 25) - 1)).toBeLessThan(5e-4);
    });

    test("a frustum: its cone and two discs", async () => {
        const report = await exactSurfaceBody(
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
        expect(report.exactFaces).toBe(3);
        expect(report.closed).toBe(true);
        // (π h / 3)(R² + R r + r²)
        const exact = ((Math.PI * 10) / 3) * (64 + 32 + 16);
        expect(Math.abs(report.shape!.volume() / exact - 1)).toBeLessThan(5e-4);
    });

    test("a plate with holes and rounded corners, meshed by the kernel and turned off every axis", async () => {
        const at = (x: number, y: number, z: number) => new XYZ({ x, y, z });
        let part: IShape = shapeFactory.box(
            new Plane({ origin: at(0, 0, 0), normal: XYZ.unitZ, xvec: XYZ.unitX }),
            40,
            30,
            8,
        ).value;
        // the four vertical edges rounded
        const edges = part.findSubShapes(ShapeTypes.edge) as IEdge[];
        const vertical = edges.flatMap((e, i) => {
            const [a, b] = e.ends();
            return Math.abs(a.x - b.x) < 1e-9 && Math.abs(a.y - b.y) < 1e-9 ? [i] : [];
        });
        part = shapeFactory.fillet(part, vertical, 3).value;
        for (const [x, y, depth] of [
            [10, 15, 8],
            [30, 15, 8],
            [20, 7, 5],
        ]) {
            const hole = shapeFactory.cylinder(XYZ.unitZ, at(x, y, 8 - depth), 3, depth + 1).value;
            part = shapeFactory.booleanCut([part], [hole]).value;
        }
        const turned = part.transformed(Matrix4.fromAxisRad(at(5, 3, 2), at(0.3, 0.8, 0.5), 0.7));
        const report = await exactSurfaceBody(trianglesOf(turned));
        expect(report.closed).toBe(true);
        expect(report.exactShare).toBeGreaterThan(0.99);
        expect(report.shape!.shapeType).toBe(ShapeTypes.solid);
        expect(Math.abs(report.shape!.volume() / turned.volume() - 1)).toBeLessThan(1e-3);
        const kinds = surfaceKinds(report.shape!.findSubShapes(ShapeTypes.face) as IFace[]);
        // two through holes, a blind one, four rounds; top, bottom, four sides, the blind hole's floor
        // a hole's wall, round its axis, gets its cylinder trimmed by the kernel's seam mending
        expect((kinds["CylindricalSurface"] ?? 0) + (kinds["RectangularSurface"] ?? 0)).toBe(7);
        expect(kinds["Plane"]).toBe(7);
    });
});

describe("exact-surface body of a scan", () => {
    /** A ball of radius 20 in about 25 000 triangles, every vertex moved up to `noise` along its radius. */
    function noisyBall(noise: number): number[] {
        let seed = 7;
        const random = () => {
            seed = (seed * 16807) % 2147483647;
            return seed / 2147483647;
        };
        const [rings, around] = [100, 128];
        const at: number[][][] = [];
        for (let i = 0; i <= rings; i++) {
            const phi = (Math.PI * i) / rings;
            const row: number[][] = [];
            for (let j = 0; j < around; j++) {
                const theta = (2 * Math.PI * j) / around;
                const r = 20 + (i === 0 || i === rings ? 0 : (random() - 0.5) * 2 * noise);
                row.push([
                    r * Math.sin(phi) * Math.cos(theta),
                    r * Math.sin(phi) * Math.sin(theta),
                    r * Math.cos(phi),
                ]);
            }
            at.push(row);
        }
        const soup: number[] = [];
        for (let i = 0; i < rings; i++)
            for (let j = 0; j < around; j++) {
                const k = (j + 1) % around;
                if (i > 0) soup.push(...at[i][j], ...at[i + 1][j], ...at[i][k]);
                if (i < rings - 1) soup.push(...at[i][k], ...at[i + 1][j], ...at[i + 1][k]);
            }
        return soup;
    }

    test("read at a CAD mesh's tolerance it falls apart and is refused; at a scan's it is one sphere", async () => {
        const soup = noisyBall(0.02);
        const strict = await exactSurfaceBody(soup);
        expect(strict.error).toBe("too many faces");
        expect(strict.shape).toBeUndefined();
        const loose = await exactSurfaceBody(soup, { factor: 100 });
        expect(loose.error).toBeUndefined();
        expect(loose.closed).toBe(true);
        expect(loose.byKind["sphere"]).toBeGreaterThan(0.99);
    }, 120_000);
});

/** KERN3D_EXACT_CORPUS=<dir>: every STL under it built as an exact-surface body, one line each to KERN3D_EXACT_LOG. */
const corpus = process.env["KERN3D_EXACT_CORPUS"];
describe.skipIf(corpus === undefined)("STL exact corpus", () => {
    const files: string[] = [];
    const walk = (dir: string) => {
        for (const entry of readdirSync(dir)) {
            const full = path.join(dir, entry);
            if (statSync(full).isDirectory()) walk(full);
            else if (entry.toLowerCase().endsWith(".stl")) files.push(full);
        }
    };
    if (corpus !== undefined) walk(corpus);
    const log = (line: string) => {
        console.log(line);
        const file = process.env["KERN3D_EXACT_LOG"];
        if (file)
            appendFileSync(
                file,
                `${line}
`,
            );
    };
    test.each(files)("%s", async (file) => {
        const soup = readStl(file);
        const started = Date.now();
        const factor = Number(process.env["KERN3D_EXACT_FACTOR"] ?? "1");
        const report = await exactSurfaceBody(soup, { factor });
        const seconds = ((Date.now() - started) / 1000).toFixed(1);
        const mesh = weldTriangles(soup);
        const volume = Math.abs(meshVolume(mesh));
        const shape = report.shape;
        const valid = shape?.checkShape() ?? false;
        const off = report.closed && shape !== undefined ? Math.abs(shape.volume() / volume - 1) : Number.NaN;
        const kinds = Object.entries(report.byKind)
            .map(([k, v]) => `${k} ${(v * 100).toFixed(1)}%`)
            .join(", ");
        log(
            `EXACT ${path.basename(file)}: ${mesh.areas.length} tris, ${report.regions} regions, exact ${(report.exactShare * 100).toFixed(1)}% ` +
                `(${report.exactFaces} faces: ${kinds}), mesh tris ${report.meshTriangles}, closed ${report.closed}, valid ${valid}, ` +
                `volume off ${(off * 100).toFixed(3)}%, ${seconds} s`,
        );
        shape?.dispose();
    }, 900_000);
});

/** A binary or text STL's triangles. */
function readStl(file: string): Float64Array {
    const buf = readFileSync(file);
    const n = buf.length >= 84 ? buf.readUInt32LE(80) : 0;
    if (84 + n * 50 === buf.length) {
        const out = new Float64Array(n * 9);
        for (let i = 0; i < n; i++)
            for (let k = 0; k < 9; k++) out[9 * i + k] = buf.readFloatLE(84 + 50 * i + 12 + 4 * k);
        return out;
    }
    const numbers = [...buf.toString("latin1").matchAll(/vertex\s+(\S+)\s+(\S+)\s+(\S+)/g)].flatMap((m) => [
        +m[1],
        +m[2],
        +m[3],
    ]);
    return Float64Array.from(numbers);
}
