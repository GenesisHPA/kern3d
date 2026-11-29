// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { EditableShapeNode, type GroupNode, I18n, type IFace, Result, ShapeTypes, XYZ } from "@chili3d/core";
import {
    binaryStl,
    createMockApplication,
    createMockVisualWithDocument,
    TestDocument,
} from "@chili3d/core/test-utils";
import {
    clearKernelAborts,
    editableBodyOf,
    type FeatureData,
    type ParametricBodyNode,
    type ShellFeatureData,
} from "@chili3d/parametric";
import { initWasm, OccShapeConverter, ShapeFactory } from "@chili3d/wasm";
import { capturePickedHoleFace } from "../../parametric/src/commands/holeFace";
import { holePointUV } from "../../parametric/src/features/hole";
import { captureProfileRef } from "../../parametric/src/features/profileRef";
import { importStlNode } from "../src/stlImport";

/**
 * A user's STL lamp shade (Kern3D 0.9.14, 2026-11-29): a thin-walled shade open at the bottom
 * with a flat 3 mm top, imported as a body, then a hole drilled in the top. The toast said
 * «MakeThickSolidByJoinTracked Error: RuntimeError: Aborted(undefined)» — a SHELL's kernel call,
 * not the hole's. The hole itself builds; the shell (Оболочка) sitting before it in the chain
 * aborts the kernel, a failed feature stops the chain, and it was re-run — re-aborting the
 * kernel — on every later edit, the hole's commit included, so the hole never landed.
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

afterEach(() => clearKernelAborts());

type Pt = [number, number]; // (r, z)

/**
 * The shade's triangles: a closed (r, z) section — outer wall up, the 3 mm top across to the
 * axis, back under it, inner wall down — revolved in `segments` facets about +Z. Every triangle
 * is wound to face away from the material, as an exported STL is.
 */
function lampTriangles(segments = 48): number[][] {
    const section: Pt[] = [
        [120, 0],
        [41, 190],
        [0, 190],
        [0, 187],
        [38, 187],
        [117, 0],
    ];
    let area = 0;
    for (let i = 0; i < section.length; i++) {
        const [a, b] = [section[i], section[(i + 1) % section.length]];
        area += a[0] * b[1] - b[0] * a[1];
    }
    const at = ([r, z]: Pt, k: number) => {
        const t = (2 * Math.PI * k) / segments;
        return [r * Math.cos(t), r * Math.sin(t), z];
    };
    const out: number[][] = [];
    for (let i = 0; i < section.length; i++) {
        const p = section[i];
        const q = section[(i + 1) % section.length];
        // outward normal of the section edge p→q, in the (r, z) plane
        const sign = area > 0 ? 1 : -1;
        const [nr, nz] = [sign * (q[1] - p[1]), -sign * (q[0] - p[0])];
        for (let k = 0; k < segments; k++) {
            const quad = [at(p, k), at(q, k), at(q, k + 1), at(p, k + 1)];
            for (const tri of [
                [quad[0], quad[1], quad[2]],
                [quad[0], quad[2], quad[3]],
            ]) {
                const u = tri[1].map((x, j) => x - tri[0][j]);
                const v = tri[2].map((x, j) => x - tri[0][j]);
                const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
                if (Math.hypot(...n) < 1e-9) continue; // the axis end of a fan
                const t = (2 * Math.PI * (k + 0.5)) / segments;
                const outward = [nr * Math.cos(t), nr * Math.sin(t), nz];
                const flip = n[0] * outward[0] + n[1] * outward[1] + n[2] * outward[2] < 0;
                out.push((flip ? [tri[0], tri[2], tri[1]] : tri).flat());
            }
        }
    }
    return out;
}

/** The STL imported the way the app does, then made a parametric body (Тело → Сделать редактируемым). */
async function importedBody(stl: Uint8Array): Promise<ParametricBodyNode> {
    const doc = new TestDocument({ application: createMockApplication() });
    doc.visual = createMockVisualWithDocument(doc) as any;
    const imported = await importStlNode(doc, "lamp.stl", stl);
    expect(imported.isOk).toBe(true);
    const node = (imported.value as GroupNode).firstChild;
    expect(node).toBeInstanceOf(EditableShapeNode);
    const body = editableBodyOf(node as EditableShapeNode)!;
    doc.modelManager.addNode(body);
    return body;
}

/** The flat top: the biggest planar face facing `up`, at the body's far end along it. */
function topFace(body: ParametricBodyNode, up: "y" | "z") {
    const faces = body.shape.value.findSubShapes(ShapeTypes.face) as IFace[];
    let best: { face: IFace; index: number; area: number } | undefined;
    faces.forEach((face, index) => {
        const [, n] = face.normal(0, 0);
        if (n[up] < 1 - 1e-6) return;
        const area = face.area();
        if (best === undefined || area > best.area) best = { face, index, area };
    });
    expect(best).toBeDefined();
    return best!;
}

/** The hole as the Hole command commits it: one center in the middle of the picked face. */
function hole(body: ParametricBodyNode, top: ReturnType<typeof topFace>, depth?: number): FeatureData {
    const picked = capturePickedHoleFace(body, top.face, body.worldTransform(), top.index);
    const box = top.face.boundingBox();
    const center = new XYZ(
        (box.min.x + box.max.x) / 2,
        (box.min.y + box.max.y) / 2,
        (box.min.z + box.max.z) / 2,
    );
    return {
        id: "h1",
        type: "hole",
        face: picked.ref,
        points: [holePointUV(picked.worldFrame, center)],
        style: "simple",
        diameter: 16.28,
        ...(depth === undefined ? {} : { depth }),
    };
}

function shell(body: ParametricBodyNode, top: ReturnType<typeof topFace>): ShellFeatureData {
    return {
        id: "s1",
        type: "shell",
        faces: [captureProfileRef(top.face, body.faceIdAt(top.index))],
        thickness: 2,
    };
}

const errors = (body: ParametricBodyNode) => body.featureItems().map((x) => x.error);
/** The material a Ø16.28 hole takes out of the 3 mm flat top. */
const CAP_PLUG = Math.PI * 8.14 * 8.14 * 3;

describe("a hole in the top of an imported STL lamp shade", () => {
    test.each([
        ["the user's blind depth", 57.817],
        ["through all (the panel's default)", undefined],
    ])(
        "%s goes through the 3 mm top and nothing else",
        async (_, depth) => {
            const body = await importedBody(binaryStl(lampTriangles() as any));
            const before = body.shape.value.volume();
            const top = topFace(body, "z");
            body.setFeaturesEmitShapeChanged([...body.features, hole(body, top, depth)]);
            expect(errors(body)).toEqual([undefined, undefined]);
            expect(before - body.shape.value.volume()).toBeCloseTo(CAP_PLUG, 0);
        },
        120_000,
    );

    test("a shell the kernel aborts on is tried once: the hole after it does not re-run it, and lands once it is deleted", async () => {
        const body = await importedBody(binaryStl(lampTriangles() as any));
        const before = body.shape.value.volume();
        const top = topFace(body, "z");
        const original = shapeFactory.makeThickSolidByJoinTracked;
        // the abort the user's lamp gives (measured below on the real file), as the wrapper reports it
        const aborting = rs.fn(() => Result.err(I18n.translate("error.kernel.aborted")) as any);
        shapeFactory.makeThickSolidByJoinTracked = aborting;
        try {
            body.setFeaturesEmitShapeChanged([...body.features, shell(body, top)]);
            const message = I18n.translate("error.feature.shellKernelAborted");
            expect(errors(body)).toEqual([undefined, message]);
            expect(aborting).toHaveBeenCalledTimes(1);

            body.setFeaturesEmitShapeChanged([...body.features, hole(body, top, 57.817)]);
            // the failed shell still stops the chain (its row says how to get going again) …
            expect(errors(body)[1]).toBe(message);
            // … but the kernel is not asked a second time
            expect(aborting).toHaveBeenCalledTimes(1);
            expect(body.shape.value.volume()).toBeCloseTo(before, 3);

            body.setFeaturesEmitShapeChanged(body.features.filter((f) => f.type !== "shell"));
            expect(errors(body)).toEqual([undefined, undefined]);
            expect(before - body.shape.value.volume()).toBeCloseTo(CAP_PLUG, 0);
        } finally {
            shapeFactory.makeThickSolidByJoinTracked = original;
        }
    }, 120_000);
});

/** The user's own file — opt-in (300 KB, not committed): set KERN3D_LAMP_STL or keep it at the default path. */
const LAMP_STL = process.env["KERN3D_LAMP_STL"] ?? "C:\\Users\\alexe\\hole-run\\lampe_koekken.stl";

describe.skipIf(!existsSync(LAMP_STL))("the user's lampe_koekken.stl", () => {
    test("the hole builds; a shell aborts the kernel once and then only its message comes back", async () => {
        const body = await importedBody(new Uint8Array(readFileSync(LAMP_STL)));
        const before = body.shape.value.volume();
        // the file is Y-up: its flat 3 mm top is at y = 190
        const top = topFace(body, "y");
        expect(top.face.normal(0, 0)[0].y).toBeCloseTo(190, 3);

        body.setFeaturesEmitShapeChanged([...body.features, hole(body, top, 57.817)]);
        expect(errors(body)).toEqual([undefined, undefined]);
        const drilled = before - body.shape.value.volume();
        expect(drilled).toBeGreaterThan(0.95 * CAP_PLUG);
        expect(drilled).toBeLessThan(1.01 * CAP_PLUG);

        const tracked = rs.spyOn(shapeFactory, "makeThickSolidByJoinTracked");
        try {
            body.setFeaturesEmitShapeChanged([body.features[0], shell(body, top)]);
            const message = I18n.translate("error.feature.shellKernelAborted");
            expect(errors(body)).toEqual([undefined, message]);
            body.setFeaturesEmitShapeChanged([...body.features, hole(body, top, 57.817)]);
            expect(errors(body)[1]).toBe(message);
            expect(tracked).toHaveBeenCalledTimes(1);
        } finally {
            tracked.mockRestore();
        }
    }, 300_000);
});
