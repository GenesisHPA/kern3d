// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
    AUTO_TARGETS,
    featureListEdits,
    type IEdge,
    type IFace,
    type INodeVisual,
    type IShape,
    Plane,
    ShapeTypes,
    Transaction,
    type VisualShapeData,
    XYZ,
} from "@chili3d/core";
import { createMockApplication, createMockVisualWithDocument, TestDocument } from "@chili3d/core/test-utils";
import * as wasmKernel from "@chili3d/wasm";
import { initWasm, OccShapeConverter, ShapeFactory } from "@chili3d/wasm";
import { SandboxTriangulator } from "../../builder/src/stlSafeMesh";
import { OccShape } from "../../wasm/src/shape";
import { commitBooleanTargets, resolveTargetBodies } from "../src/commands/booleanTargets";
import "../src/commands/featureListEdits";
import { meshToSolid } from "../src/commands/meshToSolid";
import { pickedFaceOf } from "../src/commands/primitiveCommand";
import type { ExtrudeFeatureData } from "../src/features/feature";
import { ParametricBodyNode } from "../src/parametricBodyNode";
import { SketchNode } from "../src/sketch/sketchNode";
import type { BuiltModel } from "../src/stlRebuild/build";
import { rebuildPart } from "../src/stlRebuild/rebuild";
import { setSafeTriangulator } from "../src/stlRebuild/safeMesh";
import { solidVolume, trianglesOf } from "../src/stlRebuild/verify";
import "../src/features";
import "./sketch/setup";

const WASM_BINARY = readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../wasm/lib/chili-wasm.wasm"),
);

const at = (x: number, y: number, z: number) => new XYZ({ x, y, z });
const box = (x: number, y: number, z: number, dx: number, dy: number, dz: number) =>
    shapeFactory.box(new Plane({ origin: at(x, y, z), normal: XYZ.unitZ, xvec: XYZ.unitX }), dx, dy, dz)
        .value;
const cyl = (axis: XYZ, base: XYZ, r: number, h: number) => shapeFactory.cylinder(axis, base, r, h).value;
const cut = (a: IShape, ...b: IShape[]) => shapeFactory.booleanCut([a], b).value;

/** The side hole the tests fill: Ø12 through the 3 mm wall at x = 0..3, centre y 25, z 20. */
const HOLE = { y: 25, z: 20, r: 6, wall: 3 };
const HOLE_VOLUME = Math.PI * HOLE.r ** 2 * HOLE.wall;

let doc: TestDocument;
let model: BuiltModel;
let body: ParametricBodyNode;
let volume: number;

/** A housing like the user's BODY_M3_V2 (an open box, holes through its walls) through STL and back, rebuilt. */
beforeAll(async () => {
    await initWasm({ wasmBinary: WASM_BINARY });
    for (const [name, value] of [
        ["shapeFactory", new ShapeFactory()],
        ["shapeConverter", new OccShapeConverter()],
    ] as const) {
        Object.defineProperty(globalThis, name, { value, writable: true, configurable: true });
    }
    setSafeTriangulator(new SandboxTriangulator(wasmKernel));
    const part = cut(
        cut(box(0, 0, 0, 80, 50, 40), box(HOLE.wall, 3, 3, 74, 44, 40)),
        cyl(XYZ.unitX, at(-1, HOLE.y, HOLE.z), HOLE.r, 5),
        cyl(XYZ.unitY, at(40, -1, 18), 5, 5),
        cyl(XYZ.unitZ, at(20, 25, -1), 2, 5),
    );
    const bytes = shapeConverter.convertToSTL([part], { binary: true } as never)
        .value as unknown as Uint8Array;
    const stl = OccShape.wrap((globalThis as any).wasm.Converter.convertFromStl(bytes).shape);
    doc = new TestDocument({ application: createMockApplication() });
    doc.visual = createMockVisualWithDocument(doc) as any;
    const report = await rebuildPart(doc, trianglesOf(stl), meshToSolid(stl).value, "part");
    expect(report.error).toBeUndefined();
    model = report.model!;
    body = model.body;
    volume = solidVolume(body.shape.value);
}, 300_000);

const owner = (node: ParametricBodyNode) => ({ node }) as unknown as INodeVisual;
const volumeNow = () => solidVolume(body.shape.value);

/** The side hole's wall as a pick on the body: the cylindrical face of radius 6 in the wall. */
function holeWall(): VisualShapeData {
    const faces = body.shape.value.findSubShapes(ShapeTypes.face) as IFace[];
    const index = faces.findIndex((face) => {
        const surface = face.surface() as unknown as { radius?: number };
        const box = face.boundingBox();
        return Math.abs((surface.radius ?? 0) - HOLE.r) < 1e-3 && box.max.x <= HOLE.wall + 1e-3;
    });
    expect(index).toBeGreaterThanOrEqual(0);
    return { shape: faces[index], owner: owner(body), transform: body.worldTransform(), indexes: [index] };
}

/** The side hole's sketch: the rebuild's own, a circle on the wall's plane. */
function holeSketch(): SketchNode {
    const sketch = model.sketches.find(
        (s) => s.name.startsWith("Отверстие") && Math.abs(s.plane.normal.x) > 0.9,
    );
    expect(sketch).toBeDefined();
    return sketch!;
}

describe("an STL-rebuilt housing edited like any body", () => {
    test("the holes are named on the timeline, not all «Выдавливание»", () => {
        const holes = body.featureItems().filter((item) => item.name?.startsWith("Отверстие"));
        expect(holes.length).toBeGreaterThanOrEqual(3);
        const side = body.features.find((f) => f.type === "extrude" && f.sketchId === holeSketch().id);
        expect(side?.name).toBe(holeSketch().name);
    });

    test("the hole's Ø changed in its sketch: one undo step, the body follows, undo puts it back", () => {
        const sketch = holeSketch();
        const data = sketch.data;
        const circle = data.entities[0];
        expect(circle.type).toBe("circle");
        const undos = doc.history.undoCount();
        Transaction.execute(doc, "hole Ø", () => {
            const params = [...circle.params];
            params[2] = 8;
            sketch.setDataEmitShapeChanged({ ...data, entities: [{ ...circle, params }] });
        });
        expect(doc.history.undoCount()).toBe(undos + 1);
        expect(volumeNow()).toBeCloseTo(volume - Math.PI * (8 ** 2 - HOLE.r ** 2) * HOLE.wall, 0);
        doc.history.undo();
        expect(volumeNow()).toBeCloseTo(volume, 3);
    });

    test("the hole filled by removing its wall: the body's next feature, not a plain shape in its place", () => {
        const before = body.features.length;
        expect(featureListEdits()?.removeFaces(doc, body, [holeWall()])).toBe(true);
        expect(body.parent).toBeDefined();
        expect(body.features).toHaveLength(before + 1);
        expect(body.features.at(-1)?.type).toBe("removeFeature");
        expect(body.featureItems().at(-1)?.error).toBeUndefined();
        expect(volumeNow()).toBeCloseTo(volume + HOLE_VOLUME, 0);
        doc.history.undo();
        expect(body.features).toHaveLength(before);
        expect(volumeNow()).toBeCloseTo(volume, 3);
    });

    test("joined with another body: a boolean feature of the body, undone in one step", () => {
        const plug = new ParametricBodyNode({
            document: doc,
            features: [
                {
                    id: "plug",
                    type: "primitive",
                    primitive: "cylinder",
                    origin: { x: -2, y: HOLE.y, z: HOLE.z },
                    axis: { x: 1, y: 0, z: 0 },
                    radius: HOLE.r + 1,
                    height: HOLE.wall + 2,
                },
            ],
        });
        doc.modelManager.addNode(plug);
        const before = body.features.length;
        expect(featureListEdits()?.boolean(doc, body, [plug], "fuse", false)).toBe(true);
        expect(body.features).toHaveLength(before + 1);
        expect(body.featureItems().at(-1)?.error).toBeUndefined();
        // the hole is filled and the plug's 2 mm outside the wall stands on it
        const outside = Math.PI * (HOLE.r + 1) ** 2 * 2;
        expect(volumeNow()).toBeCloseTo(volume + HOLE_VOLUME + outside, 0);
        doc.history.undo();
        expect(body.features).toHaveLength(before);
        expect(volumeNow()).toBeCloseTo(volume, 3);
        doc.modelManager.rootNode.remove(plug);
    });

    test("a sketch on the wall, a circle over the hole, extruded as a join: the hole is filled, a hidden body is left alone", () => {
        // the original an STL rebuild hides behind its rebuilt body overlaps it everywhere
        const hidden = new ParametricBodyNode({
            document: doc,
            features: [
                {
                    id: "h",
                    type: "primitive",
                    primitive: "box",
                    origin: { x: 0, y: 0, z: 0 },
                    dx: 80,
                    dy: 50,
                    dz: 40,
                },
            ],
        });
        doc.modelManager.addNode(hidden);
        hidden.visible = false;
        const hiddenFeatures = hidden.features.length;
        const plane = new Plane({ origin: at(0, 0, 0), normal: XYZ.unitX.reverse(), xvec: XYZ.unitY });
        const sketch = new SketchNode({ document: doc, plane, data: { entities: [], constraints: [] } });
        doc.modelManager.addNode(sketch);
        // the circle in sketch coordinates: x along +y, y along the plane's yvec
        const centre = plane.project(at(0, HOLE.y, HOLE.z));
        const u = centre.sub(plane.origin).dot(plane.xvec);
        const v = centre.sub(plane.origin).dot(plane.yvec);
        sketch.setDataEmitShapeChanged({
            entities: [{ id: 1, type: "circle", params: [u, v, HOLE.r + 2] }],
            constraints: [],
        });
        const feature: ExtrudeFeatureData = {
            id: "fill",
            type: "extrude",
            sketchId: sketch.id,
            depth: -HOLE.wall,
        };
        const toolBox = shapeFactory.box(
            new Plane({ origin: at(0, HOLE.y - 8, HOLE.z - 8), normal: XYZ.unitZ, xvec: XYZ.unitX }),
            HOLE.wall,
            16,
            16,
        ).value;
        const targets = resolveTargetBodies(doc, toolBox.boundingBox(), AUTO_TARGETS);
        expect(targets).toEqual([body]);
        Transaction.execute(doc, "fill", () => commitBooleanTargets(doc, feature, "fuse", targets));
        expect(body.featureItems().at(-1)?.error).toBeUndefined();
        expect(volumeNow()).toBeCloseTo(volume + HOLE_VOLUME, 0);
        expect(hidden.features).toHaveLength(hiddenFeatures);
        doc.history.undo();
        expect(volumeNow()).toBeCloseTo(volume, 3);
    });

    test("a pick on a hole's rim (its centre snapped, no face under the pointer) stands on the wall it goes through", () => {
        const edges = body.shape.value.findSubShapes(ShapeTypes.edge) as IEdge[];
        const index = edges.findIndex((edge) => {
            try {
                const curve = edge.curve.basisCurve as unknown as { radius?: number; center?: XYZ };
                return (
                    Math.abs((curve.radius ?? 0) - HOLE.r) < 1e-3 &&
                    Math.abs((curve.center?.x ?? 1) - 0) < 1e-3
                );
            } catch {
                return false;
            }
        });
        expect(index).toBeGreaterThanOrEqual(0);
        const rim: VisualShapeData = {
            shape: edges[index],
            owner: owner(body),
            transform: body.worldTransform(),
            indexes: [index],
        };
        const face = pickedFaceOf({
            view: undefined as never,
            type: "center",
            point: at(0, HOLE.y, HOLE.z),
            shapes: [rim],
        });
        expect(face).toBeDefined();
        expect(face!.shape.shapeType).toBe(ShapeTypes.face);
        const [, normal] = (face!.shape as IFace).normal(0, 0);
        expect(Math.abs(normal.x)).toBeCloseTo(1, 6);
    });
});
