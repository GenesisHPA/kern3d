// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { readFileSync } from "node:fs";
import path from "node:path";
import { Document } from "@chili3d/app";
import {
    Constants,
    EditableShapeNode,
    type GroupNode,
    I18n,
    type IApplication,
    type IFace,
    PubSub,
    Result,
    resetKernelCrashNote,
    ShapeTypes,
    XYZ,
} from "@chili3d/core";
import { binaryStl, createMockApplication } from "@chili3d/core/test-utils";
import {
    clearKernelAborts,
    editableBodyOf,
    type FeatureData,
    ParametricBodyNode,
    reloadKernelAbortsForTests,
    type ShellFeatureData,
} from "@chili3d/parametric";
import { initWasm, OccShapeConverter, ShapeFactory } from "@chili3d/wasm";
import { capturePickedHoleFace } from "../../parametric/src/commands/holeFace";
import { holePointUV } from "../../parametric/src/features/hole";
import { captureProfileRef } from "../../parametric/src/features/profileRef";
import { importStlNode } from "../src/stlImport";

/**
 * A user's report (Kern3D 0.9.14, 2026-11-29): an STL lamp shade imported as a body, a shell on it
 * the kernel aborts on, a hole behind it — then «Сохранить», re-open, and the document opened
 * EMPTY. The body stores no shape, only its feature list (the imported BREP text included), so the
 * file was intact; on open the chain ran from scratch, stopped at the failing step, and a body
 * that had no previous shape to keep was left with none at all.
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

afterEach(() => {
    clearKernelAborts();
    resetKernelCrashNote();
});

/** A faceted thin-walled shade (open bottom, flat 3 mm top at z = 190), as an STL exports it. */
function shadeTriangles(segments = 24): number[][] {
    const section: [number, number][] = [
        [120, 0],
        [41, 190],
        [0, 190],
        [0, 187],
        [38, 187],
        [117, 0],
    ];
    const at = ([r, z]: [number, number], k: number) => {
        const t = (2 * Math.PI * k) / segments;
        return [r * Math.cos(t), r * Math.sin(t), z];
    };
    const out: number[][] = [];
    for (let i = 0; i < section.length; i++) {
        const p = section[i];
        const q = section[(i + 1) % section.length];
        // the section runs clockwise in (r, z): its outward normal is (dz, -dr)
        const [nr, nz] = [q[1] - p[1], -(q[0] - p[0])];
        for (let k = 0; k < segments; k++) {
            const quad = [at(p, k), at(q, k), at(q, k + 1), at(p, k + 1)];
            for (const tri of [
                [quad[0], quad[1], quad[2]],
                [quad[0], quad[2], quad[3]],
            ]) {
                const u = tri[1].map((x, j) => x - tri[0][j]);
                const v = tri[2].map((x, j) => x - tri[0][j]);
                const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
                if (Math.hypot(...n) < 1e-9) continue;
                const t = (2 * Math.PI * (k + 0.5)) / segments;
                const flip = n[0] * nr * Math.cos(t) + n[1] * nr * Math.sin(t) + n[2] * nz < 0;
                out.push((flip ? [tri[0], tri[2], tri[1]] : tri).flat());
            }
        }
    }
    return out;
}

/** An application whose storage keeps what «Сохранить» writes, as IndexedDB would (a structured clone). */
function appWithStore(): { app: IApplication; saved: Map<string, unknown> } {
    const saved = new Map<string, unknown>();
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

async function shadeBody(document: Document): Promise<ParametricBodyNode> {
    const imported = await importStlNode(document, "lamp.stl", binaryStl(shadeTriangles() as any));
    expect(imported.isOk).toBe(true);
    const node = (imported.value as GroupNode).firstChild;
    expect(node).toBeInstanceOf(EditableShapeNode);
    const body = editableBodyOf(node as EditableShapeNode)!;
    document.modelManager.addNode(body);
    return body;
}

function topFace(body: ParametricBodyNode) {
    const faces = body.shape.value.findSubShapes(ShapeTypes.face) as IFace[];
    let best: { face: IFace; index: number; area: number } | undefined;
    faces.forEach((face, index) => {
        if (face.normal(0, 0)[1].z < 1 - 1e-6) return;
        const area = face.area();
        if (best === undefined || area > best.area) best = { face, index, area };
    });
    expect(best).toBeDefined();
    return best!;
}

function shellAndHole(body: ParametricBodyNode): FeatureData[] {
    const top = topFace(body);
    const shell: ShellFeatureData = {
        id: "s1",
        type: "shell",
        faces: [captureProfileRef(top.face, body.faceIdAt(top.index))],
        thickness: 2,
    };
    const picked = capturePickedHoleFace(body, top.face, body.worldTransform(), top.index);
    const hole: FeatureData = {
        id: "h1",
        type: "hole",
        face: picked.ref,
        points: [holePointUV(picked.worldFrame, new XYZ(0, 0, 190))],
        style: "simple",
        diameter: 16.28,
        depth: 57.817,
    };
    return [shell, hole];
}

const bodiesOf = (document: Document) =>
    document.modelManager.findNodes((n) => n instanceof ParametricBodyNode) as ParametricBodyNode[];

/** Every abort of the shell's kernel call, as the wrapper reports it. */
function abortingShell() {
    const original = shapeFactory.makeThickSolidByJoinTracked;
    const aborting = rs.fn(() => Result.err(I18n.translate("error.kernel.aborted")) as any);
    shapeFactory.makeThickSolidByJoinTracked = aborting;
    return { aborting, restore: () => (shapeFactory.makeThickSolidByJoinTracked = original) };
}

describe("save → open of a body whose chain fails part-way", () => {
    test("the body opens with the shape before the failing step, the step marked failed, and a toast says so", async () => {
        const { app } = appWithStore();
        const document = new Document(app, "lamp");
        const body = await shadeBody(document);
        const volume = body.shape.value.volume();
        const shell = abortingShell();
        const toasts: unknown[][] = [];
        const listener = (...args: unknown[]) => toasts.push(args);
        try {
            body.setFeaturesEmitShapeChanged([...body.features, ...shellAndHole(body)]);
            // in the session the failed shell keeps the shape on screen
            expect(body.featureItems()[1].error).toBe(I18n.translate("error.feature.shellKernelAborted"));
            expect(body.shape.value.volume()).toBeCloseTo(volume, 3);

            await document.save();
            // a fresh process: no memo, the shell aborts again
            clearKernelAborts();
            PubSub.default.sub("showToast", listener as any);
            const reopened = (await Document.open(app, document.id)) as Document;
            expect(reopened).toBeDefined();

            const [loaded] = bodiesOf(reopened);
            expect(loaded).toBeDefined();
            expect(loaded.features.map((f) => f.type)).toEqual(["imported", "shell", "hole"]);
            expect(loaded.shape.isOk).toBe(true);
            expect(loaded.shape.value.volume()).toBeCloseTo(volume, 3);
            expect(loaded.mesh.faces?.position.length ?? 0).toBeGreaterThan(0);
            const items = loaded.featureItems();
            expect(items[0].error).toBeUndefined();
            expect(items[1].error).toBeDefined();

            const loadToast = toasts.find((t) => t[0] === "toast.document.openedWithErrors{0}");
            expect(loadToast).toBeDefined();
            expect(String(loadToast![1])).toContain(I18n.translate("command.feature.shell"));
            expect(String(loadToast![1])).toContain(loaded.name);

            // once the failing step is deleted, the hole after it lands
            loaded.setFeaturesEmitShapeChanged(loaded.features.filter((f) => f.type !== "shell"));
            expect(loaded.featureItems().map((x) => x.error)).toEqual([undefined, undefined]);
            expect(loaded.shape.value.volume()).toBeLessThan(volume - 100);
            reopened.dispose();
        } finally {
            PubSub.default.remove("showToast", listener as any);
            shell.restore();
            document.dispose();
        }
    }, 120_000);

    test("re-opened in a later session on the same machine, the remembered abort is not re-run", async () => {
        const { app } = appWithStore();
        const document = new Document(app, "lamp");
        const body = await shadeBody(document);
        const shell = abortingShell();
        try {
            body.setFeaturesEmitShapeChanged([...body.features, ...shellAndHole(body)]);
            expect(shell.aborting).toHaveBeenCalledTimes(1);
            await document.save();
            reloadKernelAbortsForTests(); // a new session reads the memo back from storage
            const reopened = (await Document.open(app, document.id)) as Document;
            const [loaded] = bodiesOf(reopened);
            expect(loaded.shape.isOk).toBe(true);
            expect(loaded.featureItems()[1].error).toBe(I18n.translate("error.feature.shellKernelAborted"));
            expect(shell.aborting).toHaveBeenCalledTimes(1);
            reopened.dispose();
        } finally {
            shell.restore();
            document.dispose();
        }
    }, 120_000);

    test("the saved feature list is the session's, imported BREP included, after the kernel aborted", async () => {
        const { app, saved } = appWithStore();
        const document = new Document(app, "lamp");
        const body = await shadeBody(document);
        const shell = abortingShell();
        try {
            body.setFeaturesEmitShapeChanged([...body.features, ...shellAndHole(body)]);
            const before = body.featuresJson;
            await document.save();
            const stored = JSON.stringify(saved.get(`${Constants.DocumentTable}/${document.id}`));
            expect(stored).toContain(JSON.stringify(before));
            expect(JSON.parse(before)[0].brep.length).toBeGreaterThan(1000);
        } finally {
            shell.restore();
            document.dispose();
        }
    }, 120_000);

    test("a body whose very first step cannot be read opens empty but says so, with what to do", async () => {
        const { app } = appWithStore();
        const document = new Document(app, "lamp");
        await shadeBody(document);
        await document.save();
        const read = rs.spyOn(shapeConverter, "convertFromBrep").mockImplementation(() => {
            throw new WebAssembly.RuntimeError("memory access out of bounds");
        });
        const toasts: unknown[][] = [];
        const listener = (...args: unknown[]) => toasts.push(args);
        PubSub.default.sub("showToast", listener as any);
        try {
            const reopened = (await Document.open(app, document.id)) as Document;
            expect(reopened).toBeDefined();
            const [loaded] = bodiesOf(reopened);
            expect(loaded.featureItems()[0].error).toBe(I18n.translate("error.kernel.crashed"));
            const loadToast = toasts.find((t) => t[0] === "toast.document.openedWithErrors{0}");
            expect(loadToast).toBeDefined();
            expect(String(loadToast![1])).toContain(I18n.translate("toast.document.restartAfterCrash"));
            reopened.dispose();
        } finally {
            PubSub.default.remove("showToast", listener as any);
            read.mockRestore();
            document.dispose();
        }
    }, 120_000);
});
