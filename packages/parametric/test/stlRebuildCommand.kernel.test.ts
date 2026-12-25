// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
    EditableShapeNode,
    featureListEdits,
    GroupNode,
    I18n,
    type IApplication,
    type IFace,
    type INode,
    type INodeVisual,
    type IPicker,
    type ISelection,
    type IShape,
    Plane,
    PubSub,
    ShapeTypes,
    Signal,
    SourceMeshes,
    type VisualShapeData,
    XYZ,
} from "@chili3d/core";
import { createMockApplication, createMockVisualWithDocument, TestDocument } from "@chili3d/core/test-utils";
import * as wasmKernel from "@chili3d/wasm";
import { initWasm, OccShapeConverter, ShapeFactory } from "@chili3d/wasm";
import { rs } from "@rstest/core";
import { SandboxTriangulator } from "../../builder/src/stlSafeMesh";
import { OccShape } from "../../wasm/src/shape";
import "../src/commands/featureListEdits";
import { makeEditable } from "../src/commands/makeEditableCommand";
import { meshToSolid } from "../src/commands/meshToSolid";
import { RebuildFromMeshCommand } from "../src/commands/rebuildFromMeshCommand";
import { ParametricBodyNode } from "../src/parametricBodyNode";
import { setSafeTriangulator } from "../src/stlRebuild/safeMesh";
import { rememberSourceTriangles, sourceTriangles } from "../src/stlRebuild/sourceMesh";
import { trianglesOf } from "../src/stlRebuild/verify";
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

/** A selection that keeps nodes and emits `onNodeChanged` like the app's. */
function fakeSelection(): ISelection {
    let selected: INode[] = [];
    const onNodeChanged = new Signal<(nodes: INode[]) => void>();
    return {
        onNodeChanged,
        onShapeChanged: new Signal(),
        getSelectedNodes: () => [...selected],
        clearSelection: () => {
            selected = [];
        },
        setSelectedNodes(nodes: INode[]) {
            selected = [...nodes];
            onNodeChanged.emit([...selected]);
            return selected.length;
        },
    } as unknown as ISelection;
}

let doc: TestDocument;
let app: IApplication;
const pickNode = rs.fn(async () => [] as any[]);

/** The housing (an open box, holes through its walls) as an STL comes in: a group with an editable body. */
function importHousing(name: string): ParametricBodyNode {
    const part = cut(
        cut(box(0, 0, 0, 80, 50, 40), box(3, 3, 3, 74, 44, 40)),
        cyl(XYZ.unitX, at(-1, 25, 20), 6, 5),
        cyl(XYZ.unitZ, at(20, 25, -1), 2, 5),
    );
    const bytes = shapeConverter.convertToSTL([part], { binary: true } as never)
        .value as unknown as Uint8Array;
    const stl = OccShape.wrap((globalThis as any).wasm.Converter.convertFromStl(bytes).shape);
    const imported = new EditableShapeNode({ document: doc, name, shape: meshToSolid(stl).value });
    rememberSourceTriangles(imported.id, trianglesOf(stl));
    const group = new GroupNode({ document: doc, name: `${name}.stl` });
    group.add(imported);
    doc.modelManager.addNode(group);
    // what `DefaultDataExchange.import` does on the way in
    makeEditable([group]);
    const body = group.firstChild;
    expect(body).toBeInstanceOf(ParametricBodyNode);
    return body as ParametricBodyNode;
}

/** «Перестроить операциями» run as from the ribbon, to its end; the toasts it said (key, text). */
async function rebuild(): Promise<{ keys: string[]; texts: unknown[] }> {
    const keys: string[] = [];
    const texts: unknown[] = [];
    const listener = (key: string, text: unknown) => {
        keys.push(key);
        texts.push(text);
    };
    PubSub.default.sub("showToast", listener as any);
    try {
        await new RebuildFromMeshCommand().execute(app);
        // the command hands its work to the progress runner and returns: wait for its last word
        const until = Date.now() + 280_000;
        while (!keys.some((k) => k.startsWith("toast.rebuildFromMesh") || k === "error.default:{0}")) {
            if (Date.now() > until) throw new Error("the rebuild did not finish");
            await new Promise((r) => setTimeout(r, 50));
        }
        return { keys, texts };
    } finally {
        PubSub.default.remove("showToast", listener as any);
    }
}

const bodies = () =>
    doc.modelManager.findNodes((n) => n instanceof ParametricBodyNode) as ParametricBodyNode[];

beforeAll(async () => {
    await initWasm({ wasmBinary: WASM_BINARY });
    for (const [name, value] of [
        ["shapeFactory", new ShapeFactory()],
        ["shapeConverter", new OccShapeConverter()],
    ] as const) {
        Object.defineProperty(globalThis, name, { value, writable: true, configurable: true });
    }
    setSafeTriangulator(new SandboxTriangulator(wasmKernel));
    useFreshDocument();
}, 120_000);

/** A new document the command works on (as after closing the app and opening a file). */
function useFreshDocument(): TestDocument {
    doc = new TestDocument({
        application: createMockApplication(),
        selection: fakeSelection(),
        picker: { pickNode } as unknown as IPicker,
    });
    doc.visual = createMockVisualWithDocument(doc) as any;
    app = { activeView: { document: doc } } as unknown as IApplication;
    return doc;
}

describe("«Перестроить операциями» on an imported STL (0.9.23 regression)", () => {
    let original: ParametricBodyNode;
    let rebuilt: ParametricBodyNode;

    test("import STL → rebuild: the body is rebuilt, its operations on the timeline, the original hidden", async () => {
        original = importHousing("Корпус 180-110-v2");
        const { keys: toasts } = await rebuild();
        expect(toasts).toContain("toast.rebuildFromMesh{0}{1}");
        expect(pickNode).not.toHaveBeenCalled();
        const visible = bodies().filter((b) => b.visible);
        expect(visible).toHaveLength(1);
        rebuilt = visible[0];
        expect(rebuilt).not.toBe(original);
        expect(rebuilt.name).toBe("Корпус 180-110-v2");
        expect(original.visible).toBe(false);
        // the timeline: the rebuild's own operations, the holes among them by name
        const items = rebuilt.featureItems();
        expect(items.length).toBeGreaterThan(1);
        expect(items.every((item) => item.error === undefined)).toBe(true);
        expect(items.some((item) => item.name?.startsWith("Отверстие"))).toBe(true);
    }, 300_000);

    test("the rebuilt body selected and run again: said it is rebuilt and how to start over — not «not imported»", async () => {
        doc.selection.setSelectedNodes([rebuilt], false);
        const count = bodies().length;
        const { keys, texts } = await rebuild();
        expect(keys).toEqual(["error.default:{0}"]);
        expect(texts).toEqual([I18n.translate("toast.rebuildFromMesh.alreadyRebuilt{0}", rebuilt.name)]);
        expect(pickNode).not.toHaveBeenCalled();
        expect(bodies()).toHaveLength(count);
        expect(rebuilt.visible).toBe(true);
    }, 300_000);

    test("nothing selected: the same answer, no pick waiting for a click on the hidden original", async () => {
        doc.selection.clearSelection();
        const { texts } = await rebuild();
        expect(texts).toEqual([I18n.translate("toast.rebuildFromMesh.alreadyRebuilt{0}", rebuilt.name)]);
        expect(pickNode).not.toHaveBeenCalled();
    }, 300_000);

    test("the hidden original selected in the tree: rebuilt again from the STL, as the message says", async () => {
        doc.selection.setSelectedNodes([original], false);
        const { keys } = await rebuild();
        expect(keys).toContain("toast.rebuildFromMesh{0}{1}");
        expect(original.visible).toBe(false);
        const again = bodies().filter((b) => b.visible && b !== rebuilt);
        expect(again).toHaveLength(1);
        expect(again[0].featureItems().length).toBe(rebuilt.featureItems().length);
        for (const node of [original.parent!, rebuilt, again[0]]) node.parent?.remove(node);
        for (const node of doc.modelManager.findNodes(() => true)) node.parent?.remove(node);
    }, 300_000);

    test("a hole filled on the fresh import (a feature since 0.9.23), then rebuilt: from the body as it is now", async () => {
        const body = importHousing("Корпус 2");
        const faces = body.shape.value.findSubShapes(ShapeTypes.face) as IFace[];
        const index = faces.findIndex((face) => {
            const surface = face.surface() as unknown as { radius?: number };
            return Math.abs((surface.radius ?? 0) - 6) < 0.05;
        });
        expect(index).toBeGreaterThanOrEqual(0);
        const pick: VisualShapeData = {
            shape: faces[index],
            owner: { node: body } as unknown as INodeVisual,
            transform: body.worldTransform(),
            indexes: [index],
        };
        expect(featureListEdits()?.removeFaces(doc, body, [pick])).toBe(true);
        expect(body.features).toHaveLength(2);
        expect(body.featureItems().at(-1)?.error).toBeUndefined();
        doc.selection.setSelectedNodes([body], false);
        const { keys } = await rebuild();
        expect(keys).toContain("toast.rebuildFromMesh{0}{1}");
        const now = bodies().filter((b) => b.visible);
        expect(now).toHaveLength(1);
        expect(now[0]).not.toBe(body);
        // the filled hole stays filled: the STL's own triangles (with the hole) were not used
        const radii = (now[0].shape.value.findSubShapes(ShapeTypes.face) as IFace[]).map(
            (face) => (face.surface() as unknown as { radius?: number }).radius ?? 0,
        );
        expect(radii.some((r) => Math.abs(r - 6) < 0.05)).toBe(false);
        expect(radii.some((r) => Math.abs(r - 2) < 0.05)).toBe(true);
    }, 300_000);
});

describe("«Перестроить операциями» after «Сохранить» → open (0.9.24)", () => {
    const bits = (a: Float64Array) => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);

    /** The body as a file brings it back: its feature list, and the meshes saved with it or not. */
    async function reopen(body: ParametricBodyNode, withMeshes: boolean): Promise<ParametricBodyNode> {
        const featuresJson = body.featuresJson;
        const saved = SourceMeshes.serialize(doc, body.sourceMeshKeys());
        const fresh = useFreshDocument();
        if (withMeshes) await SourceMeshes.restore(fresh, saved);
        const reloaded = new ParametricBodyNode({ document: fresh, featuresJson });
        reloaded.name = body.name;
        fresh.modelManager.addNode(reloaded);
        fresh.selection.setSelectedNodes([reloaded], false);
        return reloaded;
    }

    test("the meshes saved: rebuilt from the STL's own triangles, as right after the import", async () => {
        const body = importHousing("Корпус 3");
        const own = sourceTriangles(body)!;
        expect(own).toBeDefined();
        const reloaded = await reopen(body, true);
        expect(bits(sourceTriangles(reloaded)!)).toEqual(bits(own));
        const { keys } = await rebuild();
        expect(keys).toContain("toast.rebuildFromMesh{0}{1}");
        expect(reloaded.visible).toBe(false);
        expect(bodies().filter((b) => b.visible)).toHaveLength(1);
    }, 300_000);

    test("a project from before (no meshes in it): the display mesh, as before — still rebuilt", async () => {
        const body = importHousing("Корпус 4");
        const reloaded = await reopen(body, false);
        expect(sourceTriangles(reloaded)).toBeUndefined();
        const { keys } = await rebuild();
        expect(keys).toContain("toast.rebuildFromMesh{0}{1}");
        expect(bodies().filter((b) => b.visible)).toHaveLength(1);
    }, 300_000);
});
