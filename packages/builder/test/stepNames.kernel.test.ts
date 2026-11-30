// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { readFileSync } from "node:fs";
import path from "node:path";
import { type GroupNode, type INode, Plane } from "@chili3d/core";
import { createMockApplication, createMockVisualWithDocument, TestDocument } from "@chili3d/core/test-utils";
import { initWasm, OccShapeConverter, ShapeFactory } from "@chili3d/wasm";
import { encodeStepString, fileStem, nameStepProducts, renameTranslatorNodes } from "../src/stepNames";

let factory: ShapeFactory;
let converter: OccShapeConverter;

beforeAll(async () => {
    await initWasm({
        wasmBinary: readFileSync(path.resolve(import.meta.dirname, "../../wasm/lib/chili-wasm.wasm")),
    });
    factory = new ShapeFactory();
    converter = new OccShapeConverter();
});

function newDocument() {
    const doc = new TestDocument({ application: createMockApplication() });
    doc.visual = createMockVisualWithDocument(doc) as any;
    return doc;
}

const names = (root: INode) => {
    const out: string[] = [];
    for (let c = (root as GroupNode).firstChild; c !== undefined; c = c.nextSibling) out.push(c.name);
    return out;
};

function box(size: number) {
    return factory.box(Plane.XY, size, size, size).value;
}

const TRANSLATOR_PRODUCT = /PRODUCT\('Open CASCADE STEP translator/;

describe("STEP body names", () => {
    test("the writer names products after itself — the case the export rewrites", () => {
        const step = converter.convertToSTEP(box(10)).value;
        expect(step).toMatch(TRANSLATOR_PRODUCT);
    });

    test("an exported body comes back under its own name, Cyrillic included", () => {
        const step = converter.convertToSTEP(box(10), box(20)).value;
        const named = nameStepProducts(step, ["Корпус 1", "Lid's cap"]);
        expect(named).not.toMatch(TRANSLATOR_PRODUCT);

        const result = converter.convertFromSTEP(newDocument(), new TextEncoder().encode(named));
        expect(result.isOk).toBe(true);
        expect(names(result.value)).toEqual(["Корпус 1", "Lid's cap"]);
    });

    test("an import of a translator-named file takes the file's name", () => {
        const step = converter.convertToSTEP(box(10)).value;
        const result = converter.convertFromSTEP(newDocument(), new TextEncoder().encode(step));
        expect(names(result.value)[0]).toMatch(/^Open CASCADE STEP translator/);

        expect(renameTranslatorNodes(result.value, fileStem("bracket.step"))).toBe(1);
        expect(names(result.value)).toEqual(["bracket"]);
    });

    test("several translator-named bodies are numbered", () => {
        const step = converter.convertToSTEP(box(10), box(20)).value;
        const result = converter.convertFromSTEP(newDocument(), new TextEncoder().encode(step));
        renameTranslatorNodes(result.value, "plate");
        expect(names(result.value)).toEqual(["plate 1", "plate 2"]);
    });
});

describe("encodeStepString", () => {
    test.each([
        ["Body", "Body"],
        ["it's", "it''s"],
        [String.raw`a\b`, String.raw`a\\b`],
        ["Тело1", String.raw`\X2\04220435043B043E\X0\1`],
    ])("%s → %s", (input, expected) => {
        expect(encodeStepString(input)).toBe(expected);
    });

    test("an empty or missing name leaves the product as written", () => {
        const step =
            "#7 = PRODUCT('Open CASCADE STEP translator 8.0 1',\n  'Open CASCADE STEP translator 8.0 1','',(#8));";
        expect(nameStepProducts(step, [])).toBe(step);
        expect(nameStepProducts(step, ["  "])).toBe(step);
        expect(nameStepProducts(step, ["Plate"])).toBe("#7 = PRODUCT('Plate','Plate','',(#8));");
    });
});
