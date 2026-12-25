// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { readFileSync } from "node:fs";
import path from "node:path";
import { Document } from "@chili3d/app";
import { type GroupNode, type IApplication, type INode, type IShape, Plane, XYZ } from "@chili3d/core";
import { createMockApplication } from "@chili3d/core/test-utils";
import { makeEditable, ParametricBodyNode } from "@chili3d/parametric";
import { initWasm, OccShapeConverter, ShapeFactory } from "@chili3d/wasm";
import { sourceStillCurrent } from "../../parametric/src/commands/eligiblePick";
import { sourceTriangles } from "../../parametric/src/stlRebuild/sourceMesh";
import { importStlNode } from "../src/stlImport";
import { stlToMesh } from "../src/stlMesh";

/**
 * The STL's own triangles go with the document (0.9.24): «Перестроить операциями» after
 * «Сохранить» → open reads the part off them as right after the import — before, it took the
 * display mesh of the recovered solid (BODY_M3_V2: ten minutes instead of 70 s, 0.34 % off
 * instead of 0.00 %).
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

const at = (x: number, y: number, z: number) => new XYZ({ x, y, z });
const box = (x: number, y: number, z: number, dx: number, dy: number, dz: number) =>
    shapeFactory.box(new Plane({ origin: at(x, y, z), normal: XYZ.unitZ, xvec: XYZ.unitX }), dx, dy, dz)
        .value;

/** A plate with a round hole through it, as a binary STL. */
function plateStl(): Uint8Array {
    const hole = shapeFactory.cylinder(XYZ.unitZ, at(20, 15, -1), 4, 12).value;
    const part: IShape = shapeFactory.booleanCut([box(0, 0, 0, 40, 30, 10)], [hole]).value;
    return shapeConverter.convertToSTL([part], { binary: true } as never).value as unknown as Uint8Array;
}

/** An application whose storage keeps what «Сохранить» writes, as IndexedDB would (a structured clone). */
function appWithStore(): { app: IApplication; saved: Map<string, any> } {
    const saved = new Map<string, any>();
    const app = createMockApplication({
        storage: {
            put: async (_db: string, table: string, key: string, value: unknown) => {
                saved.set(`${table}/${key}`, structuredClone(value));
                return true;
            },
            get: async (_db: string, table: string, key: string) => saved.get(`${table}/${key}`),
        },
    });
    return { app, saved };
}

/** What `DefaultDataExchange.import` does with an STL: the group added, its body made parametric. */
async function importPlate(document: Document, bytes: Uint8Array): Promise<ParametricBodyNode> {
    const imported = await importStlNode(document, "plate.stl", bytes);
    expect(imported.isOk).toBe(true);
    document.modelManager.addNode(imported.value);
    makeEditable([imported.value]);
    const body = (imported.value as GroupNode).firstChild;
    expect(body).toBeInstanceOf(ParametricBodyNode);
    return body as ParametricBodyNode;
}

const bodiesOf = (document: Document) =>
    document.modelManager.findNodes((n: INode) => n instanceof ParametricBodyNode) as ParametricBodyNode[];

const bytesOf = (a: Float64Array) => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);

describe("an imported STL's triangles saved with the document", () => {
    test("save → open: the body's triangles come back bit for bit, the STL's own", async () => {
        const { app, saved } = appWithStore();
        const document = new Document(app, "plate");
        const bytes = plateStl();
        const body = await importPlate(document, bytes);
        const feature = body.features[0];
        expect(feature.type === "imported" && feature.sourceMesh).toMatch(/^stl-/);
        const own = Float64Array.from(stlToMesh(bytes)!.position!);
        expect(bytesOf(sourceTriangles(body)!)).toEqual(bytesOf(own));

        await document.save();
        const data = saved.get(`documents/${document.id}`);
        // the same format version as before: the meshes are an optional field older versions skip
        expect(data.version).toBe("0.7.1");
        expect(Object.keys(data.sourceMeshes)).toHaveLength(1);

        const reopened = (await Document.open(app, document.id)) as Document;
        const [loaded] = bodiesOf(reopened);
        expect(sourceStillCurrent(loaded)).toBe(true);
        expect(bytesOf(sourceTriangles(loaded)!)).toEqual(bytesOf(own));
        reopened.dispose();
        document.dispose();
    });

    test("a copy refers to the same mesh: the file carries it once; deleted bodies take theirs along", async () => {
        const { app } = appWithStore();
        const document = new Document(app, "plate");
        const body = await importPlate(document, plateStl());
        const copy = body.clone();
        body.parent!.add(copy);
        expect(copy.sourceMeshKeys()).toEqual(body.sourceMeshKeys());
        const serialized = document.serialize() as any;
        expect(Object.keys(serialized.sourceMeshes)).toEqual([...body.sourceMeshKeys()]);

        const reopened = (await Document.load(app, structuredClone(serialized))) as Document;
        const loaded = bodiesOf(reopened);
        expect(loaded).toHaveLength(2);
        expect(bytesOf(sourceTriangles(loaded[1])!)).toEqual(bytesOf(sourceTriangles(body)!));
        reopened.dispose();

        for (const node of document.modelManager.findNodes(() => true)) node.parent?.remove(node);
        expect("sourceMeshes" in document.serialize()).toBe(false);
        document.dispose();
    });

    test("a project saved before the meshes were (≤ 0.9.23, or re-saved there): opens, the rebuild falls back to the display mesh", async () => {
        const { app } = appWithStore();
        const document = new Document(app, "plate");
        await importPlate(document, plateStl());
        const old = structuredClone(document.serialize()) as any;
        delete old.sourceMeshes;

        const reopened = (await Document.load(app, old)) as Document;
        expect(reopened).toBeDefined();
        const [loaded] = bodiesOf(reopened);
        expect(loaded.shape.isOk).toBe(true);
        // the key is there, its mesh is not: no source triangles, no throw
        expect(loaded.sourceMeshKeys()).toHaveLength(1);
        expect(sourceTriangles(loaded)).toBeUndefined();
        // saved again, the dangling key writes nothing
        expect("sourceMeshes" in reopened.serialize()).toBe(false);
        reopened.dispose();
        document.dispose();
    });
});
