// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    command,
    EditableShapeNode,
    I18n,
    type IApplication,
    type ICommand,
    type INode,
    PubSub,
    Result,
    Transaction,
} from "@chili3d/core";
import type { ParametricBodyNode } from "../parametricBodyNode";
import { importedOnlyRefusal, pickImportedOnly } from "./eligiblePick";
import { mergePlanarFaces, recoverCylindersChecked } from "./meshToSolid";

/** How long one body's recovery may run: a large STL part has many runs to try. */
const BUDGET_MS = 180_000;

/** A body this works on: imported and not built on yet (later features name its faces). */
function recoverable(node: INode): node is ParametricBodyNode | EditableShapeNode {
    return importedOnlyRefusal(node, "command.modify.recoverCylinders") === undefined;
}

/**
 * "Распознать цилиндры": an imported part's faceted holes, bosses, shafts and rounds (an STL's)
 * replaced by exact cylinders — what import does by itself for small parts, here for large ones,
 * which take up to three minutes (run it again to go on). A body already built on is left alone: its later
 * features are anchored to the faces this would rebuild.
 */
@command({ key: "modify.recoverCylinders", icon: "icon-cylinder" })
export class RecoverCylindersCommand implements ICommand {
    async execute(app: IApplication): Promise<void> {
        const document = app.activeView?.document;
        if (document === undefined) return;
        const nodes = (await pickImportedOnly(document, "command.modify.recoverCylinders")).filter(
            recoverable,
        );
        if (nodes.length === 0) return;
        PubSub.default.pub(
            "showPermanent",
            async () => {
                // let the toast paint before the kernel holds the thread
                await new Promise((resolve) => setTimeout(resolve, 50));
                let changed = 0;
                Transaction.execute(document, "modify.recoverCylinders", () => {
                    for (const node of nodes) {
                        const shape = node.shape.value;
                        const recovered = recoverCylindersChecked(shape, BUDGET_MS);
                        if (recovered === shape) continue;
                        const merged = mergePlanarFaces(recovered);
                        if (node instanceof EditableShapeNode) {
                            node.shape = Result.ok(merged);
                        } else {
                            const brep = shapeConverter.convertToBrep(merged);
                            if (!brep.isOk) continue;
                            node.setFeaturesEmitShapeChanged([
                                { ...node.features[0], brep: brep.value } as never,
                            ]);
                        }
                        changed++;
                    }
                });
                document.visual.update();
                PubSub.default.pub("showToast", "toast.recoverCylinders{0}", changed);
            },
            "toast.excuting{0}",
            I18n.translate("command.modify.recoverCylinders"),
        );
    }
}
