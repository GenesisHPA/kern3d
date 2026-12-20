// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { readFileSync } from "node:fs";
import path from "node:path";
import { type GroupNode, type IFace, Matrix4, Plane, ShapeTypes, XYZ } from "@chili3d/core";
import { createMockApplication, createMockVisualWithDocument, TestDocument } from "@chili3d/core/test-utils";
import { makeEditable, type ParametricBodyNode } from "@chili3d/parametric";
import { initWasm, OccShapeConverter, ShapeFactory } from "@chili3d/wasm";
import { findIntersectingBodies } from "../../parametric/src/commands/intersectingBody";
import { captureProfileRef } from "../../parametric/src/features/profileRef";
import { captureBoundaryExternalRefs } from "../../parametric/src/sketch/commands/sketchCommands";
import { captureFaceRef, sketchPlaneOfFace } from "../../parametric/src/sketch/planeRef";
import { type SketchData, toUV } from "../../parametric/src/sketch/sketchModel";
import { SketchNode } from "../../parametric/src/sketch/sketchNode";
import "../../parametric/test/sketch/setup";
import { importStlNode } from "../src/stlImport";

/**
 * The plainest path on a body imported from an STL: a sketch on one of its flat faces (or on a
 * datum plane), a Ã˜10 circle in it, extruded as a join, a cut and a cut through all. A user wrote
 * he could not do even that on his box (180 Ã— 110 Ã— 80, 665 faces once imported); the path
 * worked on it, every step, but each feature on the body took ~3 s, two of them spent boxing the
 * 600-odd faces the boolean had left as they were (`facesConsistent`). The box of
 * `parametric-box-lid.stl` stands in for his file: the same kind of body, edges of 2e-5 mm included.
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

let doc: TestDocument;
let box: ParametricBodyNode;

beforeAll(async () => {
    doc = new TestDocument({ application: createMockApplication() });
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

const R = 5;
const DISC = Math.PI * R * R;
const facesOf = () => box.shape.value.findSubShapes(ShapeTypes.face) as IFace[];
const volume = () => box.shape.value.volume();

/** The flat face with this outward normal and area (Â±1 mmÂ²): its index in the body. */
function faceWith(normal: [number, number, number], area: number): number {
    const index = facesOf().findIndex((face) => {
        if (!face.surface().isPlanar()) return false;
        const n = face.normal(0, 0)[1];
        return (
            Math.abs(n.x - normal[0]) + Math.abs(n.y - normal[1]) + Math.abs(n.z - normal[2]) < 1e-6 &&
            Math.abs(face.area() - area) < 1
        );
    });
    if (index < 0) throw new Error(`no face ${normal} of ${area} mmÂ²`);
    return index;
}

const circleAt = (plane: Plane, centre: XYZ): SketchData => {
    const [u, v] = toUV(plane, centre);
    return { entities: [{ id: 1, type: "circle", params: [u, v, R] }], constraints: [] };
};

/** A sketch on face `index`, captured the way Â«Ð­ÑÐºÐ¸Ð·Â» captures a picked face: plane ref, boundary refs, anchor. */
function sketchOnFace(index: number, centre: XYZ): SketchNode {
    const face = facesOf()[index];
    const plane = sketchPlaneOfFace(face);
    const planeRef = captureFaceRef(box.id, face);
    planeRef.faceId = box.faceIdAt(index);
    const picked = { shape: face, transform: Matrix4.identity(), indexes: [index] } as any;
    const externalRefs = captureBoundaryExternalRefs(
        box,
        { kind: "face", data: picked, point: centre },
        plane,
    );
    const sketch = new SketchNode({
        document: doc,
        plane,
        planeRef,
        data: {
            ...circleAt(plane, centre),
            externalRefs,
            refPositions: { [box.id]: box.evaluationStopIndex() },
        },
    });
    doc.modelManager.addNode(sketch);
    return sketch;
}

/** Extrudes the sketch's circle into the box (the body the command's detection names), then restores the box. */
function extrude(
    sketch: SketchNode,
    operation: "fuse" | "cut",
    depth: number,
    extra: { reverse?: boolean; endCondition?: "throughAll"; symmetric?: boolean } = {},
): number {
    const base = box.features;
    const before = volume();
    const profiles = sketch.mesh.faces?.range.filter((x) => x.shape.shapeType === ShapeTypes.face) ?? [];
    expect(profiles).toHaveLength(1);
    const disc = profiles[0].shape as unknown as IFace;
    expect(findIntersectingBodies(doc, disc.boundingBox())).toContain(box);
    try {
        box.setFeaturesEmitShapeChanged([
            ...base,
            {
                id: "x1",
                type: "extrude",
                sketchId: sketch.id,
                depth,
                operation,
                profiles: [captureProfileRef(disc)],
                ...extra,
            },
        ]);
        expect(box.featureItems().map((x) => x.error)).toEqual([undefined, undefined]);
        expect(box.shape.value.findSubShapes(ShapeTypes.solid)).toHaveLength(1);
        return volume() - before;
    } finally {
        box.setFeaturesEmitShapeChanged(base);
    }
}

describe("a sketched circle extruded on a body imported from an STL", () => {
    test("on the bottom face: joined, cut in, cut through", () => {
        const bottom = faceWith([0, 0, -1], 15980);
        const z = facesOf()[bottom].boundingBox().min.z;
        const centre = faceCentre(facesOf()[bottom], z);
        const sketch = sketchOnFace(bottom, centre);
        expect(extrude(sketch, "fuse", 5)).toBeCloseTo(DISC * 5, 3);
        expect(extrude(sketch, "cut", 1, { reverse: true })).toBeCloseTo(-DISC, 3);
        // through the floor only: nothing else stands over its middle
        const through = extrude(sketch, "cut", 1, { reverse: true, endCondition: "throughAll" });
        expect(through).toBeLessThan(-DISC);
        sketch.parent?.remove(sketch);
    });

    test("on a side wall: joined, cut in", () => {
        const wall = faceWith([0, -1, 0], 10772);
        const face = facesOf()[wall];
        const y = face.boundingBox().min.y;
        const sketch = sketchOnFace(wall, faceCentre(face, undefined, y));
        expect(extrude(sketch, "fuse", 5)).toBeCloseTo(DISC * 5, 3);
        expect(extrude(sketch, "cut", 1, { reverse: true })).toBeCloseTo(-DISC, 3);
        sketch.parent?.remove(sketch);
    });

    test("on a datum plane through the box: cut through both walls", () => {
        const bounds = box.shape.value.boundingBox();
        const middle = (bounds.min.z + bounds.max.z) / 2;
        // YZ at x = 0 cuts across the box; a symmetric sweep longer than the box goes through it
        const sketch = new SketchNode({
            document: doc,
            plane: Plane.YZ,
            data: circleAt(Plane.YZ, new XYZ({ x: 0, y: (bounds.min.y + bounds.max.y) / 2, z: middle })),
        });
        doc.modelManager.addNode(sketch);
        const width = bounds.max.y - bounds.min.y + bounds.max.x - bounds.min.x;
        const taken = extrude(sketch, "cut", width * 2, { symmetric: true });
        expect(taken).toBeLessThan(-DISC);
        sketch.parent?.remove(sketch);
    });
});

/** The middle of a flat face's box, pinned onto the face's own plane. */
function faceCentre(face: IFace, z?: number, y?: number): XYZ {
    const b = face.boundingBox();
    return new XYZ({
        x: (b.min.x + b.max.x) / 2,
        y: y ?? (b.min.y + b.max.y) / 2,
        z: z ?? (b.min.z + b.max.z) / 2,
    });
}
