// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    type IDocument,
    Id,
    type IFace,
    type INode,
    PubSub,
    registerFeatureListEdits,
    ShapeTypes,
    Transaction,
    type VisualShapeData,
} from "@chili3d/core";
import type { FeatureData } from "../features/feature";
import { reportSilentIdLoss } from "../features/idDiagnostics";
import { captureProfileRef } from "../features/profileRef";
import { ParametricBodyNode } from "../parametricBodyNode";

/**
 * Appends `feature` to `body` as one undo step; a feature the body cannot build stays in its
 * list with its error (as from the body tab's own commands) and the error is said at once.
 */
function append(document: IDocument, body: ParametricBodyNode, name: string, feature: FeatureData): void {
    Transaction.execute(document, name, () => {
        body.setFeaturesEmitShapeChanged([...body.features, feature]);
    });
    document.visual.update();
    const error = body.featureItems().find((item) => item.id === feature.id)?.error;
    if (error !== undefined) PubSub.default.pub("showToast", "error.default:{0}", error);
}

/** The boolean as the body's next feature, the tools consumed unless they are to be kept. */
function booleanFeature(
    document: IDocument,
    target: INode,
    tools: readonly INode[],
    operation: "fuse" | "cut" | "common",
    keepTools: boolean,
): boolean {
    if (!(target instanceof ParametricBodyNode)) return false;
    const toolIds = [...new Set(tools.filter((tool) => tool !== target).map((tool) => tool.id))];
    if (toolIds.length === 0) return false;
    append(document, target, `excute feature.${operation}`, {
        id: Id.generate(),
        type: "boolean",
        operation,
        toolIds,
        consumeTools: !keepTools,
    });
    return true;
}

/** The faces' removal as the body's next feature («Удалить элемент» of the body tab). */
function removeFaces(document: IDocument, target: INode, picked: readonly VisualShapeData[]): boolean {
    if (!(target instanceof ParametricBodyNode)) return false;
    const faces = picked
        .filter((data) => data.shape.shapeType === ShapeTypes.face && data.owner.node === target)
        .map((data) => {
            const faceId = target.faceIdAt(data.indexes[0]);
            if (faceId === undefined) reportSilentIdLoss(target, "face", "a removed face has no tracked id");
            return captureProfileRef(data.shape as unknown as IFace, faceId, target.faceIdIsShared(faceId));
        });
    if (faces.length === 0) return false;
    append(document, target, "excute feature.removeFeature", {
        id: Id.generate(),
        type: "removeFeature",
        faces,
    });
    return true;
}

registerFeatureListEdits({ boolean: booleanFeature, removeFaces });
