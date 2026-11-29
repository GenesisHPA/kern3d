// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
    type IEdge,
    type IFace,
    Matrix4,
    Plane,
    PubSub,
    ShapeTypes,
    Transaction,
    type VisualNode,
    XYZ,
} from "@chili3d/core";
import { createMockApplication, createMockVisualWithDocument, TestDocument } from "@chili3d/core/test-utils";
import { initWasm, ShapeFactory } from "@chili3d/wasm";
import { axisOfShape, moveCopyMatrix } from "../../src/commands/moveCopyMath";
import { applyPlacement, isPlaceableNode } from "../../src/commands/placementPreview";
import { captureProfileRef } from "../../src/features/profileRef";
import { ParametricBodyNode } from "../../src/parametricBodyNode";
import { captureFaceRef } from "../../src/sketch/planeRef";
import type { SketchData } from "../../src/sketch/sketchModel";
import { SketchNode } from "../../src/sketch/sketchNode";
import "../sketch/setup";

const WASM_BINARY = readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../wasm/lib/chili-wasm.wasm"),
);

beforeAll(async () => {
    await initWasm({ wasmBinary: WASM_BINARY });
    Object.defineProperty(globalThis, "shapeFactory", {
        value: new ShapeFactory(),
        writable: true,
        configurable: true,
    });
});

const rect = (x0: number, y0: number, x1: number, y1: number): SketchData => ({
    entities: [
        { id: 1, type: "line", params: [x0, y0, x1, y0] },
        { id: 2, type: "line", params: [x1, y0, x1, y1] },
        { id: 3, type: "line", params: [x1, y1, x0, y1] },
        { id: 4, type: "line", params: [x0, y1, x0, y0] },
    ],
    constraints: [],
});

function newDoc(): TestDocument {
    const doc = new TestDocument({ application: createMockApplication() });
    doc.visual = createMockVisualWithDocument(doc) as any;
    return doc;
}

const round = (value: number) => Math.round(value * 1e4) / 1e4 + 0;

function extent(body: ParametricBodyNode): number[] {
    const box = body.shape.unchecked()!.boundingBox();
    return [box.min.x, box.min.y, box.min.z, box.max.x, box.max.y, box.max.z].map(round);
}

function profileOf(sketch: SketchNode) {
    const faces = sketch.mesh.faces?.range.filter((x) => x.shape.shapeType === ShapeTypes.face) ?? [];
    return captureProfileRef(faces[0].shape as unknown as IFace);
}

/** A 20×10 rectangle on the global XY datum, extruded 5 mm. */
function sketchAndBlock(doc: TestDocument) {
    const sketch = new SketchNode({
        document: doc,
        plane: new Plane({ origin: XYZ.zero, normal: XYZ.unitZ, xvec: XYZ.unitX }),
        datumPlane: "XY",
        data: rect(0, 0, 20, 10),
    });
    doc.modelManager.addNode(sketch);
    const body = new ParametricBodyNode({
        document: doc,
        features: [
            { id: "e1", type: "extrude", sketchId: sketch.id, depth: 5, profiles: [profileOf(sketch)] },
        ],
    });
    doc.modelManager.addNode(body);
    return { sketch, body };
}

function place(doc: TestDocument, nodes: VisualNode[], matrix: Matrix4, isClone = false): void {
    Transaction.execute(doc, "move/copy", () => applyPlacement(nodes, matrix, isClone));
}

function withToasts(action: () => void): string[] {
    const toasts: string[] = [];
    const original = PubSub.default.pub;
    PubSub.default.pub = ((...args: unknown[]) => {
        if (args[0] === "showToast") toasts.push(String(args[1]));
        return (original as (...a: unknown[]) => void).apply(PubSub.default, args);
    }) as typeof PubSub.default.pub;
    try {
        action();
    } finally {
        PubSub.default.pub = original;
    }
    return toasts;
}

describe("Move/Copy moves sketches", () => {
    test("a sketch is placeable", () => {
        const { sketch } = sketchAndBlock(newDoc());
        expect(isPlaceableNode(sketch)).toBe(true);
    });

    test("turning the sketch 90° about the X axis stands the extrude up; one undo puts it back", () => {
        const doc = newDoc();
        const { sketch, body } = sketchAndBlock(doc);
        expect(extent(body)).toEqual([0, 0, 0, 20, 10, 5]);

        place(doc, [sketch as unknown as VisualNode], Matrix4.fromAxisRad(XYZ.zero, XYZ.unitX, Math.PI / 2));

        expect(sketch.plane.normal.y).toBeCloseTo(-1, 9);
        expect(sketch.datumPlane).toBeUndefined();
        // the profile now stands in the XZ plane, the extrude grows along −Y
        expect(extent(body)).toEqual([0, -5, 0, 20, 0, 10]);

        doc.history.undo();
        expect(sketch.plane.normal.z).toBeCloseTo(1, 9);
        expect(sketch.datumPlane).toBe("XY");
        expect(extent(body)).toEqual([0, 0, 0, 20, 10, 5]);
    });

    test("a slide along the sketch normal keeps its base and becomes an offset", () => {
        const doc = newDoc();
        const { sketch, body } = sketchAndBlock(doc);
        place(doc, [sketch as unknown as VisualNode], Matrix4.fromTranslation(0, 0, 7));
        expect(sketch.datumPlane).toBe("XY");
        expect(sketch.planeOffset).toBeCloseTo(7, 9);
        expect(extent(body)).toEqual([0, 0, 7, 20, 10, 12]);
    });

    test("a sideways move of a sketch drawn on a face detaches it, with a message", () => {
        const doc = newDoc();
        const { body } = sketchAndBlock(doc);
        const faces = body.shape.unchecked()!.findSubShapes(ShapeTypes.face) as IFace[];
        const top = faces.find((face) => face.normal(0, 0)[1].z > 0.9)!;
        const onTop = new SketchNode({
            document: doc,
            plane: new Plane({ origin: new XYZ({ x: 0, y: 0, z: 5 }), normal: XYZ.unitZ, xvec: XYZ.unitX }),
            planeRef: captureFaceRef(body.id, top),
            data: rect(2, 2, 4, 4),
        });
        doc.modelManager.addNode(onTop);
        expect(onTop.planeRef).toBeDefined();

        const toasts = withToasts(() =>
            place(doc, [onTop as unknown as VisualNode], Matrix4.fromTranslation(30, 0, 0)),
        );

        expect(toasts).toContain("toast.sketch.detachedByMove");
        expect(onTop.planeRef).toBeUndefined();
        expect(onTop.plane.origin.x).toBeCloseTo(30, 9);
        expect(onTop.plane.origin.z).toBeCloseTo(5, 9);
        doc.history.undo();
        expect(onTop.planeRef).toBeDefined();
        expect(onTop.plane.origin.x).toBeCloseTo(0, 9);
    });

    test("a copy of a sketch is a new sketch in the new place; the original stays", () => {
        const doc = newDoc();
        const { sketch } = sketchAndBlock(doc);
        place(doc, [sketch as unknown as VisualNode], Matrix4.fromTranslation(50, 0, 0), true);
        const sketches: SketchNode[] = [];
        for (let n = doc.modelManager.rootNode.firstChild; n !== undefined; n = n.nextSibling) {
            if (n instanceof SketchNode) sketches.push(n);
        }
        expect(sketches).toHaveLength(2);
        expect(sketches[0].plane.origin.x).toBeCloseTo(0, 9);
        expect(sketches[1].plane.origin.x).toBeCloseTo(50, 9);
        expect(sketches[1].id).not.toBe(sketches[0].id);
    });

    test("a sketch turned 90° about a picked body edge swings round that edge", () => {
        const doc = newDoc();
        const { body } = sketchAndBlock(doc);
        const side = new SketchNode({
            document: doc,
            plane: new Plane({ origin: new XYZ({ x: 0, y: 0, z: 5 }), normal: XYZ.unitZ, xvec: XYZ.unitX }),
            data: rect(0, 0, 20, 4),
        });
        doc.modelManager.addNode(side);
        // the block's top edge along X at y = 0, z = 5
        const edges = body.shape.unchecked()!.findSubShapes(ShapeTypes.edge) as IEdge[];
        const edge = edges.find((e) => {
            const a = axisOfShape(e, Matrix4.identity());
            return (
                a !== undefined &&
                Math.abs(Math.abs(a.direction.x) - 1) < 1e-9 &&
                Math.abs(a.point.y) < 1e-6 &&
                Math.abs(a.point.z - 5) < 1e-6
            );
        })!;
        expect(edge).toBeDefined();
        const axis = axisOfShape(edge, Matrix4.identity())!;
        expect(Math.abs(axis.direction.x)).toBeCloseTo(1, 9);
        const zero = { dx: 0, dy: 0, dz: 0, rx: 0, ry: 0, rz: 0 };
        // +90° about +X carries +Y to +Z; about −X the other way round — either stands it up at y = 0
        place(doc, [side as unknown as VisualNode], moveCopyMatrix(zero, XYZ.zero, { axis, angle: 90 }));
        expect(Math.abs(side.plane.normal.y)).toBeCloseTo(1, 9);
        expect(side.plane.origin.y).toBeCloseTo(0, 9);
        expect(side.plane.origin.z).toBeCloseTo(5, 9);
        const box = side.shape.unchecked()!.boundingBox();
        // the 4 mm side now stands up from the edge
        expect(box.max.z - box.min.z).toBeGreaterThan(3.9);
        expect(box.max.y - box.min.y).toBeLessThan(0.2);
    });
});
