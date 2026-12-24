// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { IDocument } from "../document";
import type { INode } from "../model";
import type { VisualShapeData } from "../visual";

/**
 * The feature-list counterparts of the direct-modeling tools. A direct tool replaces the body it
 * works on with a plain shape — on a body with a feature list that throws the whole history
 * away (the timeline empties, the sketches stop driving anything). The module that owns such
 * bodies registers these, and the direct tool hands a pick on one of its bodies over to them:
 * the edit lands as one more feature of the body, in the timeline and undone like any other.
 *
 * Each returns false when the node is not one it handles (the direct tool then goes on as before).
 */
export interface FeatureListEdits {
    /** A boolean of `target` with `tools`; `keepTools` leaves the tools standing beside it. */
    boolean(
        document: IDocument,
        target: INode,
        tools: readonly INode[],
        operation: "fuse" | "cut" | "common",
        keepTools: boolean,
    ): boolean;
    /** The picked faces of `target` removed, the body healed over the gap (a hole filled). */
    removeFaces(document: IDocument, target: INode, faces: readonly VisualShapeData[]): boolean;
}

let registered: FeatureListEdits | undefined;

export function registerFeatureListEdits(edits: FeatureListEdits | undefined): void {
    registered = edits;
}

/** What the owning module registered; undefined in a build without it. */
export function featureListEdits(): FeatureListEdits | undefined {
    return registered;
}
