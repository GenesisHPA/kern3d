// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    command,
    type EditableShapeNode,
    I18n,
    type IApplication,
    type ICommand,
    type IDocument,
    type INode,
    type IProgress,
    PubSub,
    runWithProgress,
    type ShapeNode,
    subProgress,
    Transaction,
} from "@chili3d/core";
import type { ParametricBodyNode } from "../parametricBodyNode";
import { rebuildPart } from "../stlRebuild/rebuild";
import { sourceTriangles } from "../stlRebuild/sourceMesh";
import { trianglesOf } from "../stlRebuild/verify";
import { importedOnlyRefusal, pickImportedOnly } from "./eligiblePick";
import { buildExactBodies } from "./exactSurfacesCommand";

/** A rebuild further off the part than this is not kept: it would mislead more than help. */
export const KEEP_BELOW = 0.05;

/**
 * Whether the rebuild missed too many of the part's round holes (more than half of them): their
 * walls stepped round by slabs or not there at all — a body that looks like the part in volume
 * but whose holes no one can edit, so it is not kept.
 */
export function holesLost(holes: { readonly found: number; readonly missed: number } | undefined): boolean {
    return holes !== undefined && holes.found > 0 && holes.missed * 2 > holes.found;
}

/**
 * Past this share of the surface missed, the features describe the part poorly — a styled or
 * organic part, a scan — and a body of exact faces (`ExactSurfacesCommand`) is offered instead.
 */
export const OFFER_EXACT_ABOVE = 0.1;

/** Asks whether to build exact-surface bodies of the parts the features missed; builds them on yes. */
function offerExact(document: IDocument, poor: readonly { node: ShapeNode; off: number }[]): void {
    const worst = Math.max(...poor.map((p) => p.off)) * 100;
    const content = globalThis.document.createElement("div");
    content.textContent = I18n.translate("toast.rebuildFromMesh.offerExact{0}", worst.toFixed(0));
    content.style.maxWidth = "420px";
    PubSub.default.pub("showDialog", "command.modify.exactSurfaces", content, [
        {
            content: "common.confirm",
            onclick: () => {
                // the rebuilt bodies hid the sources: the exact body is built from the source again
                const sources = poor.map((p) => p.node).filter((n) => n.parent !== undefined);
                if (sources.length > 0) void buildExactBodies(document, sources, 1);
            },
        },
        { content: "common.cancel", onclick: () => {} },
    ]);
}

/** A body this works on: imported (an STL's or a STEP's solid) and not built on yet. */
function rebuildable(node: INode): node is ParametricBodyNode | EditableShapeNode {
    return importedOnlyRefusal(node, "command.modify.rebuildFromMesh") === undefined;
}

/**
 * "Перестроить операциями": an imported part rebuilt as a body of its own features — sketches
 * extruded along the part's main axis, round holes cut on their own, then what is still off
 * (side holes, pockets, bosses on other faces) rebuilt along its own axes (`rebuildPart`). The
 * new body takes the original's place in the tree; the original stays, hidden, for comparison.
 * A rebuild more than `KEEP_BELOW` off the part is discarded and says so.
 */
@command({ key: "modify.rebuildFromMesh", icon: "icon-history" })
export class RebuildFromMeshCommand implements ICommand {
    async execute(app: IApplication): Promise<void> {
        const document = app.activeView?.document;
        if (document === undefined) return;
        const nodes = (await pickImportedOnly(document, "command.modify.rebuildFromMesh")).filter(
            rebuildable,
        );
        if (nodes.length === 0) return;
        void runWithProgress(async (progress) => {
            const kept: number[] = [];
            const dropped: number[] = [];
            /** The parts refused for their holes: how many were missed, of how many. */
            const holesMissed: { missed: number; found: number }[] = [];
            /** The parts whose rebuilt surface misses the mesh badly, with the share it misses. */
            const poor: { node: ParametricBodyNode | EditableShapeNode; off: number }[] = [];
            await Transaction.executeAsync(document, "modify.rebuildFromMesh", async () => {
                for (const [index, node] of nodes.entries()) {
                    progress.throwIfCancelled();
                    const shape = node.shape.value;
                    const triangles = sourceTriangles(node.id) ?? trianglesOf(shape);
                    // several parts share the bar; each gets its slice, its name in the stage
                    const part = subProgress(progress, index / nodes.length, (index + 1) / nodes.length);
                    const named: IProgress =
                        nodes.length === 1
                            ? part
                            : {
                                  report: (fraction, stage, ...args) =>
                                      part.report(
                                          fraction,
                                          stage === undefined ? undefined : "stl.stage.part{0}{1}{2}",
                                          index + 1,
                                          nodes.length,
                                          stage === undefined ? "" : I18n.translate(stage, ...args),
                                      ),
                                  get cancelled() {
                                      return part.cancelled;
                                  },
                                  throwIfCancelled: () => part.throwIfCancelled(),
                              };
                    const report = await rebuildPart(document, triangles, shape, node.name, {
                        progress: named,
                    });
                    if ((report.surfaceOff ?? 0) > OFFER_EXACT_ABOVE || report.ratio > KEEP_BELOW)
                        poor.push({ node, off: report.surfaceOff ?? 1 });
                    const model = report.model;
                    if (model === undefined) {
                        dropped.push(1);
                        continue;
                    }
                    if (report.error !== undefined || report.ratio > KEEP_BELOW) {
                        for (const n of [model.body, ...model.sketches]) n.parent?.remove(n);
                        dropped.push(report.ratio);
                        continue;
                    }
                    // close in volume, but the holes stepped round: not what the user asked for
                    if (holesLost(report.holes)) {
                        for (const n of [model.body, ...model.sketches]) n.parent?.remove(n);
                        holesMissed.push(report.holes!);
                        continue;
                    }
                    // the rebuild right after the original, which is hidden
                    const parent = node.parent;
                    if (parent !== undefined) {
                        let anchor: INode = node;
                        for (const n of [model.body, ...model.sketches]) {
                            n.parent?.remove(n);
                            parent.insertAfter(anchor, n);
                            anchor = n;
                        }
                    }
                    node.visible = false;
                    kept.push(report.ratio);
                }
            }).finally(() => document.visual.update());
            if (kept.length > 0) {
                const worst = Math.max(...kept) * 100;
                PubSub.default.pub("showToast", "toast.rebuildFromMesh{0}{1}", kept.length, worst.toFixed(2));
            }
            if (dropped.length > 0) {
                const best = Math.min(...dropped) * 100;
                PubSub.default.pub("showToast", "toast.rebuildFromMesh.failed{0}", best.toFixed(1));
            }
            if (holesMissed.length > 0) {
                const missed = holesMissed.reduce((a, h) => a + h.missed, 0);
                const found = holesMissed.reduce((a, h) => a + h.found, 0);
                PubSub.default.pub("showToast", "toast.rebuildFromMesh.holesMissed{0}{1}", missed, found);
            }
            if (poor.length > 0) offerExact(document, poor);
        }, "command.modify.rebuildFromMesh");
    }
}
