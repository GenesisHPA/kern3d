// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { readFileSync } from "node:fs";
import path from "node:path";
import { EditableShapeNode, type GroupNode, type IFace, type INode, ShapeTypes } from "@chili3d/core";
import { createMockApplication, createMockVisualWithDocument, TestDocument } from "@chili3d/core/test-utils";
import { initWasm, OccShapeConverter, ShapeFactory } from "@chili3d/wasm";
import { importStlNode } from "../src/stlImport";

/**
 * A user's STL (Kern3D 0.9.19, 2026-12-06): a box 150 × 110 × 90 and its lid in one file — the
 * lid a 2 mm plate (z 42…44) with R3 corners, a 1 mm chamfer round its top, and four countersunk
 * screw holes 3.35 mm in from its edges, resting on the box's rim. Imported, the lid's top came
 * out an octagon: its corners, holes and all, cut off along big diagonals, the box's posts showing
 * through. The cylinder recovery had taken the four long sides of the lid's edge band — left over
 * once the corner facets were pruned from the run — for facets of one cylinder of R 91 about the
 * lid's centre (a rectangle's corners all lie on one circle) and cut that "hole" out of the part.
 *
 * Reference figures off the file's triangles: the lid's top (z 44) is the rounded rectangle
 * 148 × 108 (R2 after the chamfer) less four Ø6.3 countersinks, 15 857.15 mm² as facets; the lid
 * encloses 32 598.8 mm³, the whole file 148 323.0 mm³.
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
const LID_TOP_AREA = 15857.15;
const LID_VOLUME = 32598.8;
const MESH_VOLUME = 148323.0;
const HOLES: [number, number][] = [
    [69.5, 49.5],
    [-69.5, 49.5],
    [69.5, -49.5],
    [-69.5, -49.5],
];

const children = (node: INode) => {
    const out: INode[] = [];
    for (let c = (node as GroupNode).firstChild; c !== undefined; c = c.nextSibling) out.push(c);
    return out;
};

describe("STL import keeps a box lid whole (rounded corners, holes near the edge)", () => {
    test("the lid's top face is the full rounded plate with its four holes", async () => {
        const doc = new TestDocument({ application: createMockApplication() });
        doc.visual = createMockVisualWithDocument(doc) as any;
        const imported = await importStlNode(doc, "Parametric_box_CS.stl", STL);
        expect(imported.isOk).toBe(true);
        const bodies = children(imported.value);
        // the box and its lid touch along the rim and stay two bodies, not one fused solid
        expect(bodies.length).toBe(2);
        const shapes = bodies.map((b) => {
            expect(b).toBeInstanceOf(EditableShapeNode);
            return (b as EditableShapeNode).shape.value;
        });
        const total = shapes.reduce((v, s) => v + s.volume(), 0);
        expect(Math.abs(total - MESH_VOLUME)).toBeLessThan(MESH_VOLUME * 1e-3);

        const lid = shapes.find((s) => s.boundingBox().min.z > 41.9)!;
        expect(lid).toBeDefined();
        expect(lid.shapeType).toBe(ShapeTypes.solid);
        expect(lid.volume()).toBeCloseTo(LID_VOLUME, 0);
        const lidBox = lid.boundingBox();
        expect([lidBox.min.x, lidBox.min.y, lidBox.max.x, lidBox.max.y]).toEqual([
            expect.closeTo(-75, 3),
            expect.closeTo(-55, 3),
            expect.closeTo(75, 3),
            expect.closeTo(55, 3),
        ]);

        const tops = (lid.findSubShapes(ShapeTypes.face) as IFace[]).filter((f) => {
            const b = f.boundingBox();
            return Math.abs(b.min.z - 44) < 1e-3 && Math.abs(b.max.z - 44) < 1e-3;
        });
        expect(tops.length).toBe(1);
        const top = tops[0];
        expect(top.area()).toBeCloseTo(LID_TOP_AREA, 0);
        const box = top.boundingBox();
        expect([box.min.x, box.min.y, box.max.x, box.max.y]).toEqual([
            expect.closeTo(-74, 3),
            expect.closeTo(-54, 3),
            expect.closeTo(74, 3),
            expect.closeTo(54, 3),
        ]);
        // the outline and one boundary per countersunk hole
        expect(top.findSubShapes(ShapeTypes.wire).length).toBe(5);
        for (const [x, y] of HOLES) {
            // the hole's axis is air; the corner past it, on the round, is material
            expect(lid.containsPoint({ x, y, z: 43 })).toBe(false);
            expect(lid.containsPoint({ x: x + Math.sign(x) * 3.8, y: y + Math.sign(y) * 3.8, z: 43 })).toBe(
                true,
            );
        }
    });
});
