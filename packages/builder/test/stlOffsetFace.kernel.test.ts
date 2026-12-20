// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { readFileSync } from "node:fs";
import path from "node:path";
import { type GroupNode, type IFace, ShapeTypes } from "@chili3d/core";
import { createMockApplication, createMockVisualWithDocument, TestDocument } from "@chili3d/core/test-utils";
import { makeEditable, type ParametricBodyNode } from "@chili3d/parametric";
import { initWasm, OccShapeConverter, ShapeFactory } from "@chili3d/wasm";
import { captureProfileRef } from "../../parametric/src/features/profileRef";
import { importStlNode } from "../src/stlImport";

/**
 * Offset Face on a body rebuilt from an STL. A user's box (180 × 110 × 80, 665 faces once
 * rebuilt) refused every offset of a flat face — «Смещение грани» failed while a press-pull of
 * the very same faces worked: OCCT's offset works on the whole skin, the rebuild's edges go down
 * to 2e-5 mm, and the kernel aborts (status 5). The box of `parametric-box-lid.stl` is such a
 * body too (edges of 2.4e-5 mm; the kernel aborts at once on its faces), so it stands in for the
 * user's file here.
 *
 * Its faces measured (the box, the part below z −40): a +z pad (257 mm²) whose neighbours
 * stand square — offset by a prism; the bottom (z −46) whose neighbours are 45° chamfer facets —
 * offset by a frustum on the chamfers' planes; and a wall inside the box (facing −y, 10 772 mm²) whose ends lean.
 */

beforeAll(async () => {
    await initWasm({
        wasmBinary: readFileSync(path.resolve(import.meta.dirname, "../../wasm/lib/chili-wasm.wasm")),
    });
    for (const [name, value] of [
        ["shapeFactory", new ShapeFactory()],
        ["shapeConverter", new OccShapeConverter()],
    ] as const) {
        Object.defineProperty(globalThis, name, { value, writable: true, configurable: true });
    }
});

const STL = new Uint8Array(
    readFileSync(path.resolve(import.meta.dirname, "fixtures/parametric-box-lid.stl")),
);

let box: ParametricBodyNode;

beforeAll(async () => {
    const doc = new TestDocument({ application: createMockApplication() });
    doc.visual = createMockVisualWithDocument(doc) as any;
    const imported = await importStlNode(doc, "Parametric_box_CS.stl", STL);
    if (!imported.isOk) throw new Error(String(imported.error));
    doc.modelManager.addNode(imported.value);
    makeEditable([imported.value]);
    for (let c = (imported.value as GroupNode).firstChild; c !== undefined; c = c.nextSibling) {
        const body = c as ParametricBodyNode;
        if (body.shape.value.boundingBox().min.z < -40) box = body;
    }
    if (box === undefined) throw new Error("no box in the file");
}, 120_000);

const facesOf = (body: ParametricBodyNode) => body.shape.value.findSubShapes(ShapeTypes.face) as IFace[];
const errors = (body: ParametricBodyNode) => body.featureItems().map((x) => x.error);

/** The flat face with this outward normal and area (±1 mm²): its index in the body. */
function faceWith(body: ParametricBodyNode, normal: [number, number, number], area: number): number {
    const index = facesOf(body).findIndex((face) => {
        if (!face.surface().isPlanar()) return false;
        const n = face.normal(0, 0)[1];
        return (
            Math.abs(n.x - normal[0]) + Math.abs(n.y - normal[1]) + Math.abs(n.z - normal[2]) < 1e-6 &&
            Math.abs(face.area() - area) < 1
        );
    });
    if (index < 0) throw new Error(`no face ${normal} of ${area} mm²`);
    return index;
}

/** Offsets one face of the (otherwise untouched) box; the body's features are restored after. */
function offset(
    index: number,
    distance: number,
    check: (body: ParametricBodyNode, id: string | undefined) => void,
) {
    const base = box.features;
    const face = facesOf(box)[index];
    const id = box.faceIdAt(index);
    try {
        box.setFeaturesEmitShapeChanged([
            ...base,
            {
                id: "o1",
                type: "offsetFace",
                faces: [captureProfileRef(face, id, box.faceIdIsShared(id))],
                distance,
            },
        ]);
        check(box, id);
    } finally {
        box.setFeaturesEmitShapeChanged(base);
    }
}

const volumeOf = () => box.shape.value.volume();
/**
 * The planes of the faces named `id` after the move, as `[coordinate along axis]`. An imported
 * body's names can be shared by several faces (`faceIdIsShared`), so the moved face is looked
 * for among them rather than taken as the first.
 */
const levelsOf = (body: ParametricBodyNode, id: string | undefined, axis: "x" | "y" | "z"): number[] =>
    facesOf(body)
        .filter((face, i) => body.faceIdAt(i) === id && face.surface().isPlanar())
        .map((face) => face.normal(0, 0)[0][axis]);

describe("offset face on a body rebuilt from an STL", () => {
    test("a pad whose neighbours stand square moves out and in, keeping its name", () => {
        const pad = faceWith(box, [0, 0, 1], 256.863);
        const area = facesOf(box)[pad].area();
        const level = facesOf(box)[pad].normal(0, 0)[0].z;
        const before = volumeOf();
        for (const distance of [1, -0.5]) {
            const started = Date.now();
            offset(pad, distance, (body, id) => {
                expect(errors(body).at(-1)).toBeUndefined();
                expect(body.shape.value.findSubShapes(ShapeTypes.solid)).toHaveLength(1);
                expect(body.shape.value.volume() - before).toBeCloseTo(area * distance, 3);
                // the moved face is the face it was, now `distance` further along +z
                expect(id).toBeDefined();
                expect(levelsOf(body, id, "z").some((z) => Math.abs(z - (level + distance)) < 1e-6)).toBe(
                    true,
                );
            });
            // the kernel's offset took ~30 s to fail on the user's body; this takes a boolean
            expect(Date.now() - started).toBeLessThan(20_000);
        }
    });

    test("the bottom grows along its 45° chamfers: the chamfers' planes, carried on", () => {
        const bottom = faceWith(box, [0, 0, -1], 15980);
        const before = volumeOf();
        offset(bottom, 1, (body, id) => {
            expect(errors(body).at(-1)).toBeUndefined();
            const shape = body.shape.value;
            expect(shape.findSubShapes(ShapeTypes.solid)).toHaveLength(1);
            expect(shape.checkShape()).toBe(true);
            expect(shape.boundingBox().min.z).toBeCloseTo(-47, 6);
            // a frustum under the bottom: 1 mm high, its sides at 45°, so its bottom is 1 mm in all
            // round — a little less than the bottom's own area times 1 (measured: 15 727 mm³)
            const grown = shape.volume() - before;
            expect(grown).toBeGreaterThan(15_500);
            expect(grown).toBeLessThan(15_980);
            expect(levelsOf(body, id, "z").some((z) => Math.abs(z + 47) < 1e-6)).toBe(true);
            // the chamfers are extended, not doubled: no new faces
            expect(facesOf(body)).toHaveLength(facesOf(box).length);
        });
        expect(volumeOf()).toBeCloseTo(before, 6);
    });

    test("a side wall pushed in, its rounded ends' flat neighbours trimmed along", () => {
        const wall = faceWith(box, [0, -1, 0], 10772);
        const area = facesOf(box)[wall].area();
        const level = facesOf(box)[wall].normal(0, 0)[0].y;
        const before = volumeOf();
        offset(wall, -0.5, (body, id) => {
            expect(errors(body).at(-1)).toBeUndefined();
            const shape = body.shape.value;
            expect(shape.findSubShapes(ShapeTypes.solid)).toHaveLength(1);
            expect(shape.checkShape()).toBe(true);
            // a slab 0.5 mm thick, a little narrower where the ends lean in (measured: 5 369.6 mm³)
            const taken = before - shape.volume();
            expect(taken).toBeGreaterThan(area * 0.5 * 0.98);
            expect(taken).toBeLessThanOrEqual(area * 0.5 + 1e-6);
            expect(levelsOf(body, id, "y").some((y) => Math.abs(y - (level + 0.5)) < 1e-6)).toBe(true);
        });
    });

    test("a move no prism builds is refused at once, saying why, instead of aborting the kernel", () => {
        // the bottom pushed in would use its 45° chamfers up, so the kernel's offset would be the
        // one to try — and it aborts on this body's 2e-5 mm edges
        const bottom = faceWith(box, [0, 0, -1], 15980);
        const started = Date.now();
        offset(bottom, -0.5, (body) => {
            expect(errors(body).at(-1)).toBe("error.offsetFace.tinyEdges");
        });
        expect(Date.now() - started).toBeLessThan(10_000);
        // and the kernel is still sound afterwards: a move it can build still builds
        const pad = faceWith(box, [0, 0, 1], 256.863);
        offset(pad, 1, (body) => {
            expect(errors(body).at(-1)).toBeUndefined();
        });
    });
});
