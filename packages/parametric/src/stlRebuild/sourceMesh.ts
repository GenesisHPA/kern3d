// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { type INode, SourceMeshes } from "@chili3d/core";
import { ParametricBodyNode } from "../parametricBodyNode";

/**
 * The triangles a body was imported from: an STL's own mesh is closed and exact, while the
 * display mesh the kernel makes of the solid built from it can lose faces — and a rebuild reads
 * the part off its triangles.
 *
 * Two places: a parametric body's imported feature refers to the mesh kept with its document
 * (`sourceMesh` → `SourceMeshes`, saved with it); until the import is made such a body
 * (`makeEditable`), the triangles wait here by node id, for this session — the last few only.
 */
const pending = new Map<string, Float64Array>();
const KEEP = 8;

export function rememberSourceTriangles(nodeId: string, triangles: Float64Array): void {
    pending.delete(nodeId);
    pending.set(nodeId, triangles);
    while (pending.size > KEEP) pending.delete(pending.keys().next().value!);
}

/** The triangles remembered for the node of this id this session (see `rememberSourceTriangles`). */
export function rememberedSourceTriangles(nodeId: string): Float64Array | undefined {
    return pending.get(nodeId);
}

/** The key of the mesh a body's imported feature refers to (`ImportedFeatureData.sourceMesh`). */
export function sourceMeshKeyOf(node: INode): string | undefined {
    if (!(node instanceof ParametricBodyNode)) return undefined;
    const first = node.features[0];
    return first?.type === "imported" ? first.sourceMesh : undefined;
}

/**
 * The triangles `node` was imported from: those its first (imported) feature refers to, kept
 * with the document; else those remembered for it this session; else undefined (a STEP part, a
 * document saved before the meshes were — the caller takes the display mesh).
 */
export function sourceTriangles(node: INode): Float64Array | undefined {
    const key = sourceMeshKeyOf(node);
    const kept = key === undefined ? undefined : SourceMeshes.get((node as ParametricBodyNode).document, key);
    return kept ?? pending.get(node.id);
}

/**
 * Keeps the triangles remembered for `fromId` with `document` and returns their key for the
 * imported feature of the body that replaced that node; undefined when none were remembered.
 */
export function keepSourceTriangles(document: object, fromId: string): string | undefined {
    const triangles = pending.get(fromId);
    if (triangles === undefined) return undefined;
    pending.delete(fromId);
    return SourceMeshes.add(document, triangles);
}
