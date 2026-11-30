// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Plane } from "@chili3d/core";
import { createMockApplication, createMockVisualWithDocument, TestDocument } from "@chili3d/core/test-utils";
import { initWasm, ShapeFactory } from "@chili3d/wasm";
import { type ExtrudeFeatureData, featureHandler } from "../src/features/feature";
import { ParametricBodyNode } from "../src/parametricBodyNode";
import type { SketchData } from "../src/sketch/sketchModel";
import { SketchNode } from "../src/sketch/sketchNode";

const WASM_BINARY = readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../wasm/lib/chili-wasm.wasm"),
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

const round = (x: number) => Math.round(x * 1e6) / 1e6 || 0; // `|| 0` folds -0 into +0
const boundsOf = (body: ParametricBodyNode) => body.shape.unchecked()!.boundingBox();

function scene() {
    const doc = new TestDocument({ application: createMockApplication() });
    doc.visual = createMockVisualWithDocument(doc) as any;
    return doc;
}

/** One extruded plate body in `doc`: `sketch` on the XY plane extruded `depth` up. */
function plate(
    doc: TestDocument,
    sketch: SketchData,
    depth = 10,
    extra: Partial<ExtrudeFeatureData> = {},
): ParametricBodyNode {
    const sketchNode = new SketchNode({ document: doc, plane: Plane.XY, data: sketch });
    doc.modelManager.addNode(sketchNode);
    const body = new ParametricBodyNode({
        document: doc,
        features: [{ id: "e1", type: "extrude", sketchId: sketchNode.id, depth, ...extra }],
    });
    doc.modelManager.addNode(body);
    return body;
}

describe("symmetric extrude: depth as the whole thickness or per side", () => {
    const zRange = (body: ParametricBodyNode) => {
        const box = boundsOf(body);
        return [round(box.min.z), round(box.max.z)];
    };
    const square = rect(0, 0, 20, 20);

    test("a document written before the choice keeps its meaning: depth on each side", () => {
        // the stored shape of an older feature — symmetric, no mode
        const body = plate(scene(), square, 10, { symmetric: true });
        expect(zRange(body)).toEqual([-10, 10]);
        expect(body.shape.unchecked()!.volume()).toBeCloseTo(20 * 20 * 20, 6);
    });

    test("«вся толщина»: depth 10 is 10 mm in all, 5 on each side", () => {
        const body = plate(scene(), square, 10, { symmetric: true, symmetricMode: "total" });
        expect(zRange(body)).toEqual([-5, 5]);
        expect(body.shape.unchecked()!.volume()).toBeCloseTo(20 * 20 * 10, 6);
    });

    test("«в каждую сторону» said explicitly is the old meaning", () => {
        const body = plate(scene(), square, 10, { symmetric: true, symmetricMode: "each" });
        expect(zRange(body)).toEqual([-10, 10]);
    });

    test("the mode is ignored without symmetric, and by a measured end condition", () => {
        expect(zRange(plate(scene(), square, 10, { symmetricMode: "total" }))).toEqual([0, 10]);
    });

    test("the edit panel shows the saved mode, and turning symmetric on picks today's default", () => {
        const handler = featureHandler("extrude")!;
        const old: ExtrudeFeatureData = {
            id: "e1",
            type: "extrude",
            sketchId: "s",
            depth: 10,
            symmetric: true,
        };
        const mode = handler.parameters(old).find((p) => p.key === "symmetricMode")!;
        expect(mode.value).toBe("each");
        expect(mode.choices?.map((c) => c.value)).toEqual(["total", "each"]);

        const plain: ExtrudeFeatureData = { id: "e2", type: "extrude", sketchId: "s", depth: 10 };
        const turnedOn = handler.setParameter!(plain, "symmetric", true) as ExtrudeFeatureData;
        expect(turnedOn.symmetricMode).toBe("total");
        // an already-symmetric feature keeps what it was saved with
        expect(
            (handler.setParameter!(old, "symmetric", true) as ExtrudeFeatureData).symmetricMode,
        ).toBeUndefined();
        expect(
            (handler.setParameter!(old, "symmetricMode", "total") as ExtrudeFeatureData).symmetricMode,
        ).toBe("total");
        expect(handler.setParameter!(old, "symmetricMode", "bogus")).toBe(old);
    });
});
