// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { pathsBounds, transformPaths, translation } from "./geometry";
import { type LaserJobData, type LaserVectorObject, newLaserId, objectMatrix } from "./laserData";

/**
 * «Штриховать вместе»: several vector objects as one fill. Their outlines are taken onto the bed
 * as they stand and kept in one object, so the even-odd hatch runs across all of them — a
 * window drawn as its own path inside a house becomes a hole in the house's fill, and loose
 * strokes of different objects can be stitched into one loop. The figure each was drawn with
 * is dropped (the result is plain outlines); the operation is the first object's, as a fill.
 */
export function mergeForFill(objects: readonly LaserVectorObject[]): LaserVectorObject | undefined {
    const paths = objects.flatMap((o) => transformPaths(o.paths, objectMatrix(o)));
    if (paths.length === 0) return undefined;
    const b = pathsBounds(paths);
    const width = Math.max(b.maxX - b.minX, 1e-6);
    const height = Math.max(b.maxY - b.minY, 1e-6);
    const first = objects[0];
    const names = objects.map((o) => o.name).filter((n) => n !== "");
    return {
        id: newLaserId(),
        name: names.length > 3 ? `${names.slice(0, 3).join(" + ")} + …` : names.join(" + "),
        kind: "vector",
        x: b.minX,
        y: b.minY,
        width,
        height,
        angle: 0,
        lockAspect: true,
        rotaryAngle: first.rotaryAngle,
        paths: transformPaths(paths, translation(-b.minX, -b.minY)),
        sourceWidth: width,
        sourceHeight: height,
        op: structuredClone({ ...first.op, mode: "fill" }),
    };
}

/**
 * The job with the vector objects among `ids` (two or more) merged into one fill in the place
 * of the first of them; the merged object, or undefined when there was nothing to merge.
 */
export function hatchTogether(job: LaserJobData, ids: readonly string[]): LaserVectorObject | undefined {
    const chosen = new Set(ids);
    const vectors = job.objects.filter(
        (o): o is LaserVectorObject => chosen.has(o.id) && o.kind === "vector" && !o.hidden,
    );
    if (vectors.length < 2) return undefined;
    const merged = mergeForFill(vectors);
    if (merged === undefined) return undefined;
    const gone = new Set(vectors.map((o) => o.id));
    const at = job.objects.findIndex((o) => gone.has(o.id));
    job.objects = job.objects.filter((o, i) => i === at || !gone.has(o.id));
    job.objects[at] = merged;
    return merged;
}
