// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    command,
    EditableShapeNode,
    I18n,
    type IApplication,
    type ICommand,
    type IDocument,
    type INode,
    type INodeLinkedList,
    type IProgress,
    MeshNode,
    PubSub,
    runWithProgress,
    type ShapeNode,
    subProgress,
    Transaction,
} from "@chili3d/core";
import { exactSurfaceBody } from "../stlRebuild/exact/exactBody";
import { importedOnlyRefusal, pickEligibleNodes } from "./eligiblePick";
import { isMeshSource, worldTriangles } from "./scanCommon";

/** The dialog's last factor, for the next run (this session). */
let lastFactor = 1;

/** What the command takes: an imported body not built on yet, or a mesh (a large STL, a scan). */
function refusal(node: INode): string | undefined {
    if (node instanceof MeshNode)
        return isMeshSource(node) ? undefined : I18n.translate("toast.scan.notMesh{0}", (node as INode).name);
    return importedOnlyRefusal(node, "command.modify.exactSurfaces");
}

/** Asks for the tolerance factor; undefined when cancelled. */
function askFactor(triangles: number): Promise<number | undefined> {
    return new Promise((resolve) => {
        const content = document.createElement("div");
        const info = document.createElement("div");
        info.textContent = I18n.translate("exact.dialog.info{0}", triangles.toLocaleString("ru-RU"));
        info.style.marginBottom = "8px";
        info.style.maxWidth = "420px";
        const row = document.createElement("label");
        Object.assign(row.style, {
            display: "flex",
            justifyContent: "space-between",
            gap: "12px",
            margin: "4px 0",
        });
        const text = document.createElement("span");
        text.textContent = I18n.translate("exact.dialog.factor");
        const input = document.createElement("input");
        input.type = "number";
        input.min = "0.1";
        input.step = "any";
        input.value = String(lastFactor);
        input.style.width = "110px";
        row.append(text, input);
        const hint = document.createElement("div");
        hint.textContent = I18n.translate("exact.dialog.hint");
        Object.assign(hint.style, { opacity: "0.7", fontSize: "12px", maxWidth: "420px" });
        content.append(info, row, hint);
        const read = () => {
            const v = Number(input.value.replace(",", "."));
            return Number.isFinite(v) && v > 0 ? v : undefined;
        };
        PubSub.default.pub("showDialog", "command.modify.exactSurfaces", content, [
            {
                content: "common.confirm",
                shouldClose: () => read() !== undefined,
                onclick: () => {
                    lastFactor = read()!;
                    resolve(lastFactor);
                },
            },
            { content: "common.cancel", onclick: () => resolve(undefined) },
        ]);
    });
}

/** Several parts share the bar: each gets its slice, its name in the stage. */
function partProgress(progress: IProgress, index: number, count: number): IProgress {
    const part = subProgress(progress, index / count, (index + 1) / count);
    if (count === 1) return part;
    return {
        report: (fraction, stage, ...args) =>
            part.report(
                fraction,
                stage === undefined ? undefined : "stl.stage.part{0}{1}{2}",
                index + 1,
                count,
                stage === undefined ? "" : I18n.translate(stage, ...args),
            ),
        get cancelled() {
            return part.cancelled;
        },
        throwIfCancelled: () => part.throwIfCancelled(),
    };
}

/**
 * Exact-surface bodies of `nodes` (see `exactSurfaceBody`), each right after its source, which is
 * hidden; one undo step, with a progress window and «Отмена». The toasts say how much of the
 * surface came out exact and whether the shell closed.
 */
export async function buildExactBodies(
    document: IDocument,
    nodes: readonly (MeshNode | ShapeNode)[],
    factor: number,
): Promise<void> {
    await runWithProgress(async (progress) => {
        await Transaction.executeAsync(document, "modify.exactSurfaces", async () => {
            for (const [index, node] of nodes.entries()) {
                progress.throwIfCancelled();
                const report = await exactSurfaceBody(worldTriangles(node), {
                    factor,
                    progress: partProgress(progress, index, nodes.length),
                });
                if (report.shape === undefined) {
                    if (report.error === "too many faces")
                        PubSub.default.pub(
                            "showToast",
                            "toast.exactSurfaces.tooManyFaces{0}",
                            report.meshTriangles.toLocaleString("ru-RU"),
                        );
                    else PubSub.default.pub("showToast", "toast.exactSurfaces.failed");
                    continue;
                }
                const made = new EditableShapeNode({
                    document,
                    name: I18n.translate("exact.name{0}", node.name),
                    shape: report.shape,
                });
                const parent = node.parent as INodeLinkedList | undefined;
                if (parent !== undefined) parent.insertAfter(node, made);
                else document.modelManager.addNode(made);
                node.visible = false;
                const share = (report.exactShare * 100).toFixed(1);
                if (report.closed)
                    PubSub.default.pub(
                        "showToast",
                        "toast.exactSurfaces{0}{1}{2}",
                        share,
                        report.exactFaces,
                        report.meshTriangles,
                    );
                else
                    PubSub.default.pub(
                        "showToast",
                        "toast.exactSurfaces.open{0}{1}",
                        share,
                        report.meshTriangles,
                    );
            }
        }).finally(() => document.visual.update());
    }, "command.modify.exactSurfaces");
}

/**
 * «Точные поверхности»: a part imported as a mesh rebuilt as a body whose faces lie on the exact
 * planes, cylinders, cones, spheres and tori the mesh was cut from (`exactSurfaceBody`) — what is
 * recognised of no surface stays as its triangles. Asks for the tolerance: 1 for a mesh a CAD
 * program exported, 10–100 for a scan.
 */
@command({ key: "modify.exactSurfaces", icon: "icon-cylinder" })
export class ExactSurfacesCommand implements ICommand {
    async execute(app: IApplication): Promise<void> {
        const document = app.activeView?.document;
        if (document === undefined) return;
        const picked = await pickEligibleNodes(document, {
            refusal,
            none: () =>
                I18n.translate("toast.importedOnly.none{0}", I18n.translate("command.modify.exactSurfaces")),
            prompt: "prompt.select.importedBodies",
            multi: true,
            takeSole: true,
        });
        const nodes = picked.filter(
            (n): n is MeshNode | ShapeNode => refusal(n) === undefined && isMeshSource(n),
        );
        if (nodes.length === 0) return;
        const triangles = nodes.reduce((a, n) => a + worldTriangles(n).length / 9, 0);
        const factor = await askFactor(triangles);
        if (factor === undefined) return;
        void buildExactBodies(document, nodes, factor);
    }
}
