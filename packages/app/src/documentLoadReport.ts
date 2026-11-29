// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    type FeatureItem,
    I18n,
    type IDocument,
    type IFeatureListNode,
    type INode,
    isFeatureListNode,
    kernelCrashedThisSession,
    PubSub,
    ShapeNode,
} from "@chili3d/core";

/** How many bodies the toast names before it only counts the rest. */
const NAMED_LIMIT = 3;

type FeatureBody = ShapeNode & IFeatureListNode;

/**
 * What went wrong building a just-opened document, in one sentence per body: a body whose
 * chain stops at a failing step shows only the steps before it, and that must not look like a
 * document that opened fine (or, with nothing before the step, like an empty one).
 */
export function documentLoadProblems(document: IDocument): string[] {
    const bodies = document.modelManager.findNodes(
        (node: INode) => node instanceof ShapeNode && isFeatureListNode(node),
    ) as FeatureBody[];
    const problems: string[] = [];
    for (const body of bodies) {
        const shape = body.shape; // a body builds on its first read
        const failed = body.featureItems().find((item) => item.error !== undefined && !item.suppressed);
        if (failed === undefined) continue;
        const key = shape.isOk ? "toast.document.featureFailed{0}{1}" : "toast.document.bodyFailed{0}{1}";
        problems.push(I18n.translate(key, featureName(failed), body.name));
    }
    return problems;
}

function featureName(item: FeatureItem): string {
    return item.name !== undefined && item.name.length > 0 ? item.name : I18n.translate(item.display);
}

/**
 * Tells the user, once a document is open, what did not build in it — and, when the kernel
 * crashed earlier in this session, that its geometry was read through a damaged kernel.
 */
export function reportDocumentLoad(document: IDocument): void {
    const problems = documentLoadProblems(document);
    const crashed = kernelCrashedThisSession();
    if (problems.length === 0) {
        if (crashed) PubSub.default.pub("showToast", "toast.document.restartAfterCrash");
        return;
    }
    const named = problems.slice(0, NAMED_LIMIT);
    if (problems.length > NAMED_LIMIT) {
        named.push(I18n.translate("toast.document.moreErrors{0}", problems.length - NAMED_LIMIT));
    }
    let text = named.join("; ");
    if (crashed) text = `${text}. ${I18n.translate("toast.document.restartAfterCrash")}`;
    PubSub.default.pub("showToast", "toast.document.openedWithErrors{0}", text);
}
