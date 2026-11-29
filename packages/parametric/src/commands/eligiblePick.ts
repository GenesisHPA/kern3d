// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    AsyncController,
    EditableShapeNode,
    type FeatureItem,
    I18n,
    type I18nKeys,
    type IDocument,
    type INode,
    NodeUtils,
    PubSub,
} from "@chili3d/core";
import { ParametricBodyNode } from "../parametricBodyNode";

export interface EligiblePickOptions {
    /** Why `node` cannot be used — a sentence for a toast; undefined when it can. */
    readonly refusal: (node: INode) => string | undefined;
    /** What to say when nothing in the document can be used: what is needed, and what to do. */
    readonly none: () => string;
    /** The status-bar prompt while picking; it must say how to cancel (Esc). */
    readonly prompt: I18nKeys;
    readonly multi?: boolean;
    /** Excluded from the picker and from the candidates (e.g. the body already chosen). */
    readonly exclude?: (node: INode) => boolean;
    /**
     * With nothing selected and exactly one usable node in the document, take it without a pick:
     * there is nothing to choose, and a pick that waits for a click and then for Enter looked hung.
     */
    readonly takeSole?: boolean;
}

/**
 * The nodes a command works on: the selected ones it can use, else ones picked in the viewport.
 *
 * A picker whose filter rejects everything in the document waits forever — nothing highlights,
 * nothing can be picked, and the command keeps running, so every other command is refused as
 * "already running" (a user's «Перестроить операциями» on a lamp body that already had moves, a
 * shell and holes, 2026-11-29). So: with nothing usable in the document the picker is not entered
 * at all and the toast says what the command needs; a selected node that cannot be used says WHY;
 * and during the pick any node can be clicked, an unusable one being explained and dropped from
 * the selection instead of being silently not pickable.
 *
 * Empty when there is nothing to do (already explained) or the pick was cancelled.
 */
export async function pickEligibleNodes(document: IDocument, options: EligiblePickOptions): Promise<INode[]> {
    const usable = (node: INode) =>
        !(options.exclude?.(node) ?? false) && options.refusal(node) === undefined;
    const selected = document.selection
        .getSelectedNodes()
        .filter((node) => !options.exclude?.(node))
        .flatMap((node) => insideGroup(node, usable));
    const chosen = selected.filter(usable);
    if (chosen.length > 0) return options.multi === true ? chosen : chosen.slice(0, 1);
    if (selected.length > 0)
        PubSub.default.pub("showToast", "error.default:{0}", options.refusal(selected[0]));
    const candidates = document.modelManager.findNodes(usable);
    if (candidates.length === 0) {
        if (selected.length === 0) PubSub.default.pub("showToast", "error.default:{0}", options.none());
        return [];
    }
    if (selected.length === 0 && options.takeSole === true && candidates.length === 1) return candidates;
    if (selected.length > 0) document.selection.clearSelection();
    return pickWithReasons(document, options, usable);
}

async function pickWithReasons(
    document: IDocument,
    options: EligiblePickOptions,
    usable: (node: INode) => boolean,
): Promise<INode[]> {
    const explain = (selected: INode[]) => {
        const refused = selected.filter((node) => !usable(node));
        if (refused.length === 0) {
            // a multi pick ends on Enter, not on the click: say so, or the click seems to do nothing
            if (options.multi === true && selected.length > 0)
                PubSub.default.pub("showToast", "toast.pick.confirm{0}", selected.length);
            return;
        }
        const reason = options.refusal(refused[0]);
        if (reason !== undefined) PubSub.default.pub("showToast", "error.default:{0}", reason);
        document.selection.setSelectedNodes(refused, true);
    };
    document.selection.onNodeChanged.sub(explain);
    try {
        const picked = await document.picker.pickNode(options.prompt, new AsyncController(), {
            multi: options.multi === true,
            nodeFilter: { allow: (node) => !(options.exclude?.(node) ?? false) },
        });
        return picked.filter(usable);
    } finally {
        document.selection.onNodeChanged.remove(explain);
    }
}

/**
 * A selected group (an STL or STEP import arrives as one, named after the file) stands for the
 * usable nodes inside it; any other node for itself.
 */
function insideGroup(node: INode, usable: (node: INode) => boolean): INode[] {
    if (usable(node) || !NodeUtils.isLinkedListNode(node)) return [node];
    const inner = NodeUtils.findNodes(node, usable);
    return inner.length > 0 ? inner : [node];
}

/** How many later operations the refusal names before it stops listing. */
const LISTED_FEATURES = 4;

/**
 * Why a node is not a body the STL/STEP tools («Перестроить операциями», «Распознать цилиндры»)
 * work on: they need an imported part not built on yet — an `EditableShapeNode`, or a parametric
 * body whose only feature is the import (later features name its faces, which these rebuild).
 */
export function importedOnlyRefusal(node: INode, command: I18nKeys): string | undefined {
    const name = I18n.translate(command);
    if (node instanceof EditableShapeNode) {
        return node.shape.isOk
            ? undefined
            : I18n.translate("toast.importedOnly.noShape{0}{1}", node.name, name);
    }
    if (!(node instanceof ParametricBodyNode) || node.features[0]?.type !== "imported") {
        return I18n.translate("toast.importedOnly.notImported{0}{1}", node.name, name);
    }
    if (node.features.length > 1) {
        const later = [...new Set(node.featureItems().slice(1).map(featureName))];
        const listed =
            later.slice(0, LISTED_FEATURES).join(", ") + (later.length > LISTED_FEATURES ? ", …" : "");
        return I18n.translate("toast.importedOnly.builtOn{0}{1}{2}", node.name, name, listed);
    }
    return node.shape.isOk ? undefined : I18n.translate("toast.importedOnly.noShape{0}{1}", node.name, name);
}

function featureName(item: FeatureItem): string {
    return item.name !== undefined && item.name.length > 0 ? item.name : I18n.translate(item.display);
}

/** `pickEligibleNodes` for the STL/STEP tools: imported bodies not built on yet. */
export function pickImportedOnly(document: IDocument, command: I18nKeys): Promise<INode[]> {
    return pickEligibleNodes(document, {
        refusal: (node) => importedOnlyRefusal(node, command),
        none: () => I18n.translate("toast.importedOnly.none{0}", I18n.translate(command)),
        prompt: "prompt.select.importedBodies",
        multi: true,
        takeSole: true,
    });
}
