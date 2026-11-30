// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    EditableShapeNode,
    I18n,
    type IDataExchange,
    type IDocument,
    type INode,
    type IProgress,
    type IShape,
    NoProgress,
    PubSub,
    Result,
    ShapeNode,
    subProgress,
    type VisualNode,
} from "@chili3d/core";
import { makeEditable } from "@chili3d/parametric";
import { fileStem, nameStepProducts, renameTranslatorNodes } from "./stepNames";
import { importStlNode } from "./stlImport";
import { buildThreeMf, type ThreeMfObject } from "./threeMf";

export class DefaultDataExchange implements IDataExchange {
    importFormats(): string[] {
        return [".step", ".stp", ".iges", ".igs", ".brep", ".stl"];
    }

    exportFormats(): string[] {
        return [".step", ".iges", ".brep", ".stl", ".stl binary", ".ply", ".ply binary", ".obj", ".3mf"];
    }

    async import(
        document: IDocument,
        files: FileList | File[],
        progress: IProgress = NoProgress,
    ): Promise<void> {
        const list = [...files];
        for (const [index, file] of list.entries()) {
            progress.throwIfCancelled();
            const step = subProgress(progress, index / list.length, (index + 1) / list.length);
            await this.handleSingleFileImport(document, file, step, index, list.length);
        }
        await progress.report(1);
    }

    private async handleSingleFileImport(
        document: IDocument,
        file: File,
        progress: IProgress,
        index: number,
        count: number,
    ) {
        let importResult: Result<INode> | undefined;
        await progress.report(0, "import.stage.read{0}{1}{2}", index + 1, count, file.name);
        const fileName = file.name.toLocaleLowerCase();
        // the conversion is one long synchronous kernel call: the window says what it waits for
        const heavy = this.extensionIs(fileName, ".stl", ".step", ".stp", ".iges", ".igs");
        if (heavy) await progress.report(0.1, "import.stage.convert{0}{1}{2}", index + 1, count, file.name);

        if (this.extensionIs(fileName, ".brep")) {
            importResult = await this.importBrep(document, file);
        } else if (this.extensionIs(fileName, ".stl")) {
            importResult = await this.importStl(document, file);
        } else if (this.extensionIs(fileName, ".step", ".stp")) {
            importResult = await this.importStep(document, file);
        } else if (this.extensionIs(fileName, ".iges", ".igs")) {
            importResult = await this.importIges(document, file);
        }

        await progress.report(0.9, "import.stage.show{0}{1}{2}", index + 1, count, file.name);
        this.handleImportResult(document, fileName, importResult);
    }

    private extensionIs(fileName: string, ...extensions: string[]): boolean {
        return extensions.some((ext) => fileName.endsWith(ext));
    }

    private handleImportResult(document: IDocument, name: string, nodeResult: Result<INode> | undefined) {
        if (!nodeResult?.isOk) {
            alert(I18n.translate("error.import.unsupportedFileType:{0}", name));
            return;
        }

        const node = nodeResult.value;
        node.name = name;
        document.modelManager.addNode(node);
        // every imported body becomes a parametric one starting with the imported shape, so
        // holes, cuts and fillets apply to it (an STL's triangles were made a solid on the way
        // in, see `importStlNode`; one that would not comes as a mesh, which this leaves alone)
        makeEditable([node]);
        document.visual.update();
    }

    async importBrep(document: IDocument, file: File) {
        const shape = shapeConverter.convertFromBrep(await file.text());
        if (!shape.isOk) {
            return Result.err(shape.error);
        }
        return Result.ok(new EditableShapeNode({ document, name: file.name, shape: shape.value }));
    }

    private async importStl(document: IDocument, file: File): Promise<Result<INode>> {
        const content = new Uint8Array(await file.arrayBuffer());
        return importStlNode(document, file.name, content);
    }

    private async importIges(document: IDocument, file: File) {
        const content = new Uint8Array(await file.arrayBuffer());
        return shapeConverter.convertFromIGES(document, content);
    }

    private async importStep(document: IDocument, file: File) {
        const content = new Uint8Array(await file.arrayBuffer());
        const result = shapeConverter.convertFromSTEP(document, content);
        // a body named by the writer, not by anyone: call it after the file instead
        if (result.isOk) renameTranslatorNodes(result.value, fileStem(file.name));
        return result;
    }

    async export(type: string, nodes: VisualNode[]): Promise<BlobPart[] | undefined> {
        if (nodes.length === 0) return undefined;

        if (type === ".3mf") return this.export3mf(nodes);

        const document = nodes[0].document;
        let shapeResult: Result<BlobPart> | undefined;
        if (type === ".ply") {
            shapeResult = document.visual.meshExporter.exportToPly(nodes, true);
        } else if (type === ".ply binary") {
            shapeResult = document.visual.meshExporter.exportToPly(nodes, false);
        } else if (type === ".obj") {
            shapeResult = document.visual.meshExporter.exportToObj(nodes);
        } else {
            const shapes = this.getExportShapes(nodes);
            if (!shapes.length) return undefined;
            // STL goes through the headless OCCT-mesh converter (not the Three.js
            // visual exporter), so the same path works in the browser and the MCP server.
            if (type === ".stl") shapeResult = this.exportStl(document, shapes, false);
            if (type === ".stl binary") shapeResult = this.exportStl(document, shapes, true);
            if (type === ".step") shapeResult = this.exportStep(document, shapes, this.exportNames(nodes));
            if (type === ".iges") shapeResult = this.exportIges(document, shapes);
            if (type === ".brep") shapeResult = this.exportBrep(document, shapes);
        }

        if (shapeResult) {
            return this.handleExportResult(shapeResult);
        }
        return undefined;
    }

    private exportableNodes(nodes: VisualNode[]): ShapeNode[] {
        return nodes.filter((x): x is ShapeNode => x instanceof ShapeNode && !x.isReferenceGeometry);
    }

    /** The names of the nodes `getExportShapes` exports, in the same order. */
    private exportNames(nodes: VisualNode[]): string[] {
        return this.exportableNodes(nodes).map((x) => x.name);
    }

    private getExportShapes(nodes: VisualNode[]): IShape[] {
        const shapes = this.exportableNodes(nodes).map((x) =>
            x.shape.value.transformedMul(x.worldTransform()),
        );

        !shapes.length && PubSub.default.pub("showToast", "error.export.noNodeCanBeExported");
        return shapes;
    }

    /** One 3MF object per body, each meshed by the kernel in world space (millimetres). */
    private async export3mf(nodes: VisualNode[]): Promise<BlobPart[] | undefined> {
        const objects: ThreeMfObject[] = [];
        for (const node of nodes) {
            if (!(node instanceof ShapeNode) || node.isReferenceGeometry || !node.shape.isOk) continue;
            const shape = node.shape.value.transformedMul(node.worldTransform());
            const faces = shape.mesh.faces;
            if (faces?.index.length) {
                objects.push({ name: node.name, position: faces.position, index: faces.index });
            }
            shape.dispose();
        }
        if (objects.length === 0) {
            PubSub.default.pub("showToast", "error.export.noNodeCanBeExported");
            return undefined;
        }
        return [(await buildThreeMf(objects)) as BlobPart];
    }

    private exportStl(doc: IDocument, shapes: IShape[], binary: boolean): Result<BlobPart> {
        return shapeConverter.convertToSTL(shapes, { binary }) as Result<BlobPart>;
    }

    /** STEP with each body's name in its PRODUCT, so a re-import shows the same names. */
    private exportStep(doc: IDocument, shapes: IShape[], names: readonly string[]) {
        const step = shapeConverter.convertToSTEP(...shapes);
        return step.isOk ? Result.ok(nameStepProducts(step.value, names)) : step;
    }

    private exportIges(doc: IDocument, shapes: IShape[]) {
        return shapeConverter.convertToIGES(...shapes);
    }

    private exportBrep(document: IDocument, shapes: IShape[]) {
        const comp = shapeFactory.combine(shapes);
        if (!comp.isOk) {
            return Result.err(comp.error);
        }

        const result = shapeConverter.convertToBrep(comp.value);
        comp.value.dispose();
        return result;
    }

    private handleExportResult(result: Result<BlobPart> | undefined) {
        if (!result?.isOk) {
            PubSub.default.pub("showToast", "error.default:{0}", result?.error);
            return undefined;
        }
        return [result.value];
    }
}
