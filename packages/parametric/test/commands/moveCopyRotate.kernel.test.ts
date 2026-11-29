// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
    BoundingBox,
    type IFace,
    Plane,
    PubSub,
    ShapeTypes,
    Transaction,
    type VisualNode,
    XYZ,
} from "@chili3d/core";
import { createMockApplication, createMockVisualWithDocument, TestDocument } from "@chili3d/core/test-utils";
import { initWasm, ShapeFactory } from "@chili3d/wasm";
import { moveCopyMatrix } from "../../src/commands/moveCopyCommand";
import { applyPlacement } from "../../src/commands/placementPreview";
import type { FeatureData } from "../../src/features/feature";
import { captureProfileRef } from "../../src/features/profileRef";
import { ParametricBodyNode } from "../../src/parametricBodyNode";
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

function block(doc: TestDocument, more: FeatureData[] = []): ParametricBodyNode {
    const sketch = new SketchNode({
        document: doc,
        plane: new Plane({ origin: XYZ.zero, normal: XYZ.unitZ, xvec: XYZ.unitX }),
        data: rect(0, 0, 20, 10),
    });
    doc.modelManager.addNode(sketch);
    const faces = sketch.mesh.faces?.range.filter((x) => x.shape.shapeType === ShapeTypes.face) ?? [];
    const body = new ParametricBodyNode({
        document: doc,
        features: [
            {
                id: "e1",
                type: "extrude",
                sketchId: sketch.id,
                depth: 5,
                profiles: [captureProfileRef(faces[0].shape as unknown as IFace)],
            },
            ...more,
        ],
    });
    doc.modelManager.addNode(body);
    return body;
}

function rotateZ90(doc: TestDocument, body: ParametricBodyNode): void {
    const pivot = BoundingBox.center(body.boundingBox());
    const matrix = moveCopyMatrix({ dx: 0, dy: 0, dz: 0, rx: 0, ry: 0, rz: 90 }, pivot);
    Transaction.execute(doc, "move/copy", () =>
        applyPlacement([body as unknown as VisualNode], matrix, false),
    );
}

describe("Move/Copy rotation lands on the body", () => {
    test("a 20×10×5 block turned 90° about Z becomes 10×20×5 about the same centre", () => {
        const doc = newDoc();
        const body = block(doc);
        expect(extent(body)).toEqual([0, 0, 0, 20, 10, 5]);
        rotateZ90(doc, body);
        expect(extent(body)).toEqual([5, -5, 0, 15, 15, 5]);
        expect(body.features.at(-1)!.type).toBe("transform");
    });

    test.each([
        ["a broken step", { id: "bad", type: "transform", matrix: [] } as unknown as FeatureData],
        [
            "a shell thicker than the body",
            { id: "bad", type: "shell", faces: [], thickness: 40, name: "Оболочка" } as FeatureData,
        ],
    ])("behind %s the turn still lands, before that step, and the user is told", (_name, failing) => {
        const doc = newDoc();
        const body = block(doc, [failing]);
        // the chain stops at the failing step and shows what the block before it builds
        expect(extent(body)).toEqual([0, 0, 0, 20, 10, 5]);
        expect(body.featureItems().find((x) => x.id === "bad")?.error).toBeTruthy();
        const toasts: unknown[][] = [];
        const original = PubSub.default.pub;
        PubSub.default.pub = ((...args: unknown[]) => {
            toasts.push(args);
            return (original as (...a: unknown[]) => void).apply(PubSub.default, args);
        }) as typeof PubSub.default.pub;
        try {
            rotateZ90(doc, body);
        } finally {
            PubSub.default.pub = original;
        }
        expect(body.features.map((x) => x.type)).toEqual(["extrude", "transform", failing.type]);
        expect(extent(body)).toEqual([5, -5, 0, 15, 15, 5]);
        expect(
            toasts.some((x) => x[0] === "showToast" && x[1] === "toast.body.moveBeforeFailedStep{0}"),
        ).toBe(true);
    });

    test("a step that broke after the body was on screen does not keep the unmoved body either", () => {
        const doc = newDoc();
        const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
        const step = { id: "bad", type: "transform", matrix: identity } as FeatureData;
        const body = block(doc, [step]);
        expect(extent(body)).toEqual([0, 0, 0, 20, 10, 5]);
        expect(body.featureItems().find((x) => x.id === "bad")?.error).toBeUndefined();
        Transaction.execute(doc, "break the step", () =>
            body.setFeaturesEmitShapeChanged([body.features[0], { ...step, matrix: [] } as FeatureData]),
        );
        expect(body.featureItems().find((x) => x.id === "bad")?.error).toBeTruthy();
        rotateZ90(doc, body);
        expect(extent(body)).toEqual([5, -5, 0, 15, 15, 5]);
    });
});
