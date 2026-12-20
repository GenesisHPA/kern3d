// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    CurveUtils,
    type IEdge,
    type IFace,
    type IShape,
    type IVertex,
    type IWire,
    type OffsetFaceProblem,
    Result,
    ShapeTypes,
    type TrackedShape,
    type XYZ,
} from "@chili3d/core";

/**
 * Offset Face without OCCT's offset, for flat faces whose neighbours are flat or stand square to
 * them. Moving such a face by `d` along its normal extends (or trims) every neighbour along its
 * own surface, so the material the move adds (d > 0) or takes away (d < 0) is a solid bounded by
 * the face, the face moved, and the neighbours' own surfaces: a prism when every neighbour
 * stands square, a frustum when some lean. The body fused with (cut by) that solid is the
 * offset — the same solid, built by a boolean.
 *
 * Why it exists: `BRepOffset_MakeOffset` offsets the WHOLE skin (every face at 0, the picked at
 * `d`), so one bad spot anywhere in the body sinks every pick on it. A body rebuilt from an STL
 * is full of such spots — measured on a user's 180×110×80 box (665 faces): edges down to 2e-5 mm,
 * below the offset's own 1e-4 tolerance, and a top face of 424 segments in 8 wires — and there
 * OCCT throws after ~30 s, which under the wasm build's disabled exception catching is an abort
 * (status 5) for every face, whichever was picked. A press-pull on the same faces works, because
 * a boolean only looks where its tool touches.
 *
 * Taken FIRST when it applies (not as a fallback): it is exact and fast, while the failure it
 * saves costs half a minute per evaluation, and a preview evaluates per drag step.
 *
 * The result is only accepted when it IS the offset: the tool must add (remove) exactly its own
 * volume — so it runs into nothing else of the body — and the body must come back one solid.
 * Anything else, and anything this cannot build (a curved face, a leaning curved neighbour, a
 * corner where more than three faces meet), returns undefined and the kernel's offset decides,
 * as before.
 *
 * History: the boolean's own, with the tool's faces and edges re-attributed to the input's — the
 * far cap is the picked face moved (it keeps that face's name, as the kernel's offset reports
 * it), a side wall is the neighbour it extends, a far-cap edge is the edge it was moved from.
 * Every pair names an input index, so the caller reads it exactly like the kernel's.
 */
export function offsetFacesByPrism(
    shape: IShape,
    faces: IFace[],
    distance: number,
): Result<TrackedShape, OffsetFaceProblem> | undefined {
    const fuse = shapeFactory.booleanFuseTracked;
    const cut = shapeFactory.booleanCutTracked;
    if (fuse === undefined || cut === undefined || faces.length === 0) return undefined;
    const owned: IShape[] = [];
    try {
        if (shape.findSubShapes(ShapeTypes.solid).length !== 1) return undefined;
        const inputFaces = shape.findSubShapes(ShapeTypes.face) as IFace[];
        const inputEdges = shape.findSubShapes(ShapeTypes.edge) as IEdge[];
        const topology = topologyOf(inputFaces, inputEdges);
        const picked = faces.map((face) => inputFaces.findIndex((f) => f.isSame(face)));
        if (picked.some((index) => index < 0)) return undefined;

        const plans: ToolPlan[] = [];
        let toolVolume = 0;
        for (const index of picked) {
            const plan = toolOf(inputFaces, inputEdges, topology, index, picked, distance, owned);
            if (plan === undefined) return undefined;
            const volume = Math.abs(plan.tool.volume());
            if (!(volume > 0)) return undefined;
            toolVolume += volume;
            plans.push(plan);
        }
        const tools = plans.map((plan) => plan.tool);
        const before = shape.volume();
        const built = distance > 0 ? fuse([shape], tools) : cut([shape], tools);
        if (!built.isOk) return undefined;
        const result = built.value.shape;
        const expected = distance > 0 ? before + toolVolume : before - toolVolume;
        if (
            result.findSubShapes(ShapeTypes.solid).length !== 1 ||
            Math.abs(result.volume() - expected) > 1e-6 * before + 1e-6
        ) {
            result.dispose();
            return undefined;
        }
        return Result.ok(reattribute(built.value, plans, inputFaces.length, inputEdges.length));
    } catch {
        return undefined;
    } finally {
        for (const x of owned) x.dispose();
    }
}

/** One picked face's tool, and what each of its edges stands for. */
interface ToolPlan {
    faceIndex: number;
    normal: XYZ;
    tool: IShape;
    /** Per edge of the face: its index in the input, the input face across it, its midpoint moved. */
    edges: { edgeIndex: number; neighbour: number; near: XYZ; far: XYZ; length: number }[];
}

/**
 * The input's edges and the faces bounding each, keyed by the edge's midpoint — built once, in a
 * pass over the body, instead of asking the kernel per edge (an STL rebuild's face can have
 * hundreds of edges, and each such question maps the whole body). A key names candidates only;
 * the caller confirms by identity.
 */
interface Topology {
    edges: Map<string, number[]>;
    faces: Map<string, number[]>;
}

function topologyOf(inputFaces: IFace[], inputEdges: IEdge[]): Topology {
    const edges = new Map<string, number[]>();
    inputEdges.forEach((edge, i) => {
        const key = keyOf(midpoint(edge));
        edges.set(key, [...(edges.get(key) ?? []), i]);
    });
    const faces = new Map<string, number[]>();
    inputFaces.forEach((face, i) => {
        for (const edge of face.findSubShapes(ShapeTypes.edge) as IEdge[]) {
            const key = keyOf(midpoint(edge));
            const list = faces.get(key) ?? [];
            if (!list.includes(i)) list.push(i);
            faces.set(key, list);
        }
    });
    return { edges, faces };
}

/** One edge of a picked face, as `toolOf` reads it. */
interface EdgeInfo {
    edge: IEdge;
    edgeIndex: number;
    neighbour: number;
    neighbourFace: IFace;
    /** The neighbour stands square to the face all along this edge. */
    square: boolean;
    straight: boolean;
    start: XYZ;
    end: XYZ;
}

/** Below this |cos| a neighbour counts as square to the moved face (≈ 0.0006°). */
const SQUARE = 1e-5;
/** A corner moving along a direction leaning further than this from the normal (|cos| below) is refused. */
const STEEP = 0.1;

function toolOf(
    inputFaces: IFace[],
    inputEdges: IEdge[],
    topology: Topology,
    faceIndex: number,
    picked: number[],
    distance: number,
    owned: IShape[],
): ToolPlan | undefined {
    const face = inputFaces[faceIndex];
    if (!face.surface().isPlanar()) return undefined;
    const normal = face.normal(0, 0)[1].normalize();
    if (normal === undefined) return undefined;
    const vec = normal.multiply(distance);
    const infos: EdgeInfo[] = [];
    for (const edge of face.findSubShapes(ShapeTypes.edge) as IEdge[]) {
        const key = keyOf(midpoint(edge));
        const edgeIndex = (topology.edges.get(key) ?? []).find((i) => inputEdges[i].isSame(edge));
        if (edgeIndex === undefined) return undefined;
        const across = (topology.faces.get(key) ?? []).filter(
            (i) =>
                i !== faceIndex && inputFaces[i].findSubShapes(ShapeTypes.edge).some((e) => e.isSame(edge)),
        );
        // a seam or a free edge is not a corner the tool can stand on
        if (across.length !== 1) return undefined;
        const neighbour = across[0];
        if (picked.includes(neighbour)) return undefined;
        const neighbourFace = inputFaces[neighbour];
        const square = squareAlong(edge, neighbourFace, normal);
        const straight = CurveUtils.isLine(edge.curve.basisCurve);
        // a leaning neighbour is followed along its plane, which only a flat one has
        if (!square && !(straight && neighbourFace.surface().isPlanar())) return undefined;
        // the corners as the body's vertices hold them, which two edges meeting there share
        // exactly (a curve's own end can sit off its vertex by the tolerance)
        const ends = (edge.findSubShapes(ShapeTypes.vertex) as IVertex[]).map((v) => v.point());
        if (ends.length === 0) return undefined;
        infos.push({
            edge,
            edgeIndex,
            neighbour,
            neighbourFace,
            square,
            straight,
            start: ends[0],
            end: ends[ends.length - 1],
        });
    }
    if (infos.length === 0) return undefined;
    const allSquare = infos.every((info) => info.square);
    const moved = allSquare ? undefined : movedCorners(infos, normal, distance);
    if (!allSquare && moved === undefined) return undefined;
    const movedOf = (point: XYZ) => (moved === undefined ? point.add(vec) : moved.get(keyOf(point))!);
    const edges = infos.map((info) => {
        const near = midpoint(info.edge);
        const far = info.straight ? movedOf(info.start).add(movedOf(info.end)).multiply(0.5) : near.add(vec);
        return {
            edgeIndex: info.edgeIndex,
            neighbour: info.neighbour,
            near,
            far,
            length: info.edge.length(),
        };
    });
    if (!infos.every((info, i) => neighbourHolds(info, edges[i].near, edges[i].far, movedOf)))
        return undefined;

    if (allSquare) {
        const base = face.clone();
        owned.push(base);
        const prism = shapeFactory.prism(base, vec);
        if (!prism.isOk) return undefined;
        owned.push(prism.value);
        return { faceIndex, normal, tool: prism.value, edges };
    }
    const tool = frustumOf(face, infos, movedOf, vec, owned);
    return tool === undefined ? undefined : { faceIndex, normal, tool, edges };
}

/**
 * Whether the neighbour across an edge survives the move as the offset would leave it. A neighbour
 * on the far side of the move (the move runs away from it) is extended, which always works; one
 * the move runs INTO is trimmed, and has to reach past the moved edge — a neighbour the move
 * would use up entirely is no longer the face beside the moved one, and the tool built on its
 * plane would carve on through whatever lies beyond it. That is the kernel's to answer (or refuse).
 */
function neighbourHolds(info: EdgeInfo, near: XYZ, far: XYZ, movedOf: (point: XYZ) => XYZ): boolean {
    const slide = far.sub(near).normalize();
    if (slide === undefined) return false;
    const neighbour = info.neighbourFace;
    // which side of the edge the neighbour lies on HERE (a face can run both ways from the face's
    // plane elsewhere): probed just across the edge, at two scales so a sliver is not missed
    const runsInto = [1e-3, 1e-5].some((step) =>
        neighbour.containsPoint(near.add(slide.multiply(step)), false, 1e-6),
    );
    if (!runsInto) return true;
    return (
        neighbour.containsPoint(far, false, 1e-6) &&
        neighbour.containsPoint(movedOf(info.start), true, 1e-6) &&
        neighbour.containsPoint(movedOf(info.end), true, 1e-6)
    );
}

/** Where every corner of the face goes (see `movedCorner`), keyed by `keyOf`; undefined when one cannot. */
function movedCorners(infos: EdgeInfo[], normal: XYZ, distance: number): Map<string, XYZ> | undefined {
    // the face's corners, each with the two face edges meeting there
    const corners = new Map<string, { point: XYZ; at: number[] }>();
    infos.forEach((info, i) => {
        for (const point of [info.start, info.end]) {
            const key = keyOf(point);
            const corner = corners.get(key) ?? { point, at: [] };
            corner.at.push(i);
            corners.set(key, corner);
        }
    });
    const moved = new Map<string, XYZ>();
    for (const [key, corner] of corners) {
        if (corner.at.length !== 2) return undefined;
        const to = movedCorner(
            corner.point,
            corner.at.map((i) => infos[i]),
            normal,
            distance,
        );
        if (to === undefined) return undefined;
        moved.set(key, to);
    }
    return moved;
}

/**
 * The solid between `face` and `face` moved, its sides on the neighbours' surfaces: a straight
 * edge joins its moved corners, a curved one — only ever beside a square neighbour — is carried
 * along the normal.
 */
function frustumOf(
    face: IFace,
    infos: EdgeInfo[],
    movedOf: (point: XYZ) => XYZ,
    vec: XYZ,
    owned: IShape[],
): IShape | undefined {
    const sides: IShape[] = [];
    const tops: IEdge[] = [];
    for (const info of infos) {
        const a = movedOf(info.start);
        const b = movedOf(info.end);
        if (info.straight) {
            if (a.distanceTo(b) < 1e-7) return undefined;
            const top = shapeFactory.line(a, b);
            if (!top.isOk) return undefined;
            owned.push(top.value);
            tops.push(top.value);
            const loop = shapeFactory.polygon([info.start, info.end, b, a, info.start]);
            if (!loop.isOk) return undefined;
            owned.push(loop.value);
            // on the neighbour's own surface: the wall it extends, not a plane fitted to four points
            const side = shapeFactory.faceFromSurface([loop.value], info.neighbourFace);
            if (!side.isOk) return undefined;
            owned.push(side.value);
            sides.push(side.value);
        } else {
            // a curved edge is only ever beside a square neighbour, and both its ends must have
            // moved straight along the normal for the carried curve to meet them
            if (a.distanceTo(info.start.add(vec)) > 1e-7 || b.distanceTo(info.end.add(vec)) > 1e-7)
                return undefined;
            const side = shapeFactory.prism(info.edge, vec);
            if (!side.isOk) return undefined;
            owned.push(side.value);
            sides.push(side.value);
            // the carried curve is the side wall's far edge (taken off the wall rather than by
            // transforming the edge, which would compose with the edge's own location)
            const far = midpoint(info.edge).add(vec);
            const sideEdges = side.value.findSubShapes(ShapeTypes.edge) as IEdge[];
            owned.push(...sideEdges);
            const top = sideEdges.find((edge) => midpoint(edge).distanceTo(far) < 1e-7);
            if (top === undefined) return undefined;
            tops.push(top);
        }
    }

    // the moved face: the face's own wires, edge for edge, outer first
    const outer = face.outerWire();
    const wires = (face.findSubShapes(ShapeTypes.wire) as IWire[]).sort(
        (p, q) => Number(q.isSame(outer)) - Number(p.isSame(outer)),
    );
    const topWires: IWire[] = [];
    const edgeAt = new Map(infos.map((info, i) => [keyOf(midpoint(info.edge)), i]));
    for (const wire of wires) {
        const loop = wire.edgeLoop();
        const indexes = loop.map((edge) => edgeAt.get(keyOf(midpoint(edge))));
        if (indexes.some((i) => i === undefined)) return undefined;
        const made = shapeFactory.wire(indexes.map((i) => tops[i!]));
        if (!made.isOk) return undefined;
        owned.push(made.value);
        topWires.push(made.value);
    }
    const top = shapeFactory.face(topWires);
    if (!top.isOk) return undefined;
    owned.push(top.value);
    const bottom = face.clone();
    owned.push(bottom);

    const sewn = shapeFactory.sewing([bottom, top.value, ...sides]);
    if (!sewn.isOk) return undefined;
    owned.push(sewn.value);
    const solids = sewn.value.findSubShapes(ShapeTypes.solid);
    if (solids.length !== 1) return undefined;
    owned.push(solids[0]);
    // sewing closes the shell whichever way its faces happen to face; a solid turned inside out
    // reads as everything BUT the frustum to a boolean
    let tool = solids[0];
    if (tool.volume() < 0) {
        tool = tool.fixSolid(1e-7);
        owned.push(tool);
    }
    if (!(tool.volume() > 0) || !tool.checkShape()) return undefined;
    return tool;
}

/**
 * Where a corner of the face goes: straight along the normal where both neighbours stand square;
 * otherwise to where the two neighbours' planes meet the moved face's plane — or, where one flat
 * neighbour holds both edges (a straight edge split in two), to where its plane meets the moved
 * face's square to the edge. Computed from the planes rather than by following the body's edge
 * between the neighbours: an STL rebuild's corners sit off the planes by their tolerance, and a
 * side wall made from such a corner would not lie on the neighbour it extends.
 */
function movedCorner(point: XYZ, at: EdgeInfo[], normal: XYZ, distance: number): XYZ | undefined {
    if (at.every((info) => info.square)) return point.add(normal.multiply(distance));
    if (!at.every((info) => info.neighbourFace.surface().isPlanar())) return undefined;
    const planeOf = (info: EdgeInfo): [XYZ, number] | undefined => {
        const [origin, n] = info.neighbourFace.normal(0, 0);
        const unit = n.normalize();
        return unit === undefined ? undefined : [unit, unit.dot(origin)];
    };
    const first = planeOf(at[0]);
    let second: [XYZ, number] | undefined;
    if (at[0].neighbour === at[1].neighbour) {
        const run = at[0].end.sub(at[0].start).normalize();
        second = run === undefined ? undefined : [run, run.dot(point)];
    } else {
        second = planeOf(at[1]);
    }
    if (first === undefined || second === undefined) return undefined;
    const to = meet(first, second, [normal, normal.dot(point) + distance]);
    if (to === undefined) return undefined;
    // a corner sliding nearly sideways is a neighbour nearly parallel to the face, not a wall
    const slide = to.sub(point).normalize();
    if (slide === undefined || Math.abs(slide.dot(normal)) < STEEP) return undefined;
    return to;
}

/** The point three planes (unit normal, offset) meet in; undefined when two of them run (nearly) parallel. */
function meet(a: [XYZ, number], b: [XYZ, number], c: [XYZ, number]): XYZ | undefined {
    const bc = b[0].cross(c[0]);
    const det = a[0].dot(bc);
    if (Math.abs(det) < 1e-4) return undefined;
    return bc
        .multiply(a[1])
        .add(c[0].cross(a[0]).multiply(b[1]))
        .add(a[0].cross(b[0]).multiply(c[1]))
        .multiply(1 / det);
}

/** Whether `neighbour` stands square to `normal` along all of `edge` (sampled at both ends and the middle). */
function squareAlong(edge: IEdge, neighbour: IFace, normal: XYZ): boolean {
    const surface = neighbour.surface();
    const first = edge.firstParameter();
    const last = edge.lastParameter();
    for (const t of [first, 0.5 * (first + last), last]) {
        const point = edge.pointAt(t);
        const uv = surface.parameter(point, 1e-3);
        if (uv === undefined) return false;
        const d = surface.d1(uv.u, uv.v);
        const n = d.d1u.cross(d.d1v).normalize();
        if (n === undefined || Math.abs(n.dot(normal)) > SQUARE) return false;
    }
    return true;
}

/**
 * The boolean's history with every tool sub-shape named after the input sub-shape it stands for
 * (see `offsetFacesByPrism`), tool items that stand for nothing dropped, and the pairs put back in
 * ascending input order — the `TrackedShape` contract. The tools follow the input in the
 * boolean's enumeration, each in its own order.
 */
function reattribute(
    built: TrackedShape,
    plans: ToolPlan[],
    faceCount: number,
    edgeCount: number,
): TrackedShape {
    const toolFaceTo: number[] = [];
    const toolEdgeTo: number[] = [];
    for (const plan of plans) {
        const toolFaces = plan.tool.findSubShapes(ShapeTypes.face) as IFace[];
        const toolEdges = plan.tool.findSubShapes(ShapeTypes.edge) as IEdge[];
        const tolerance = 1e-6;
        const matchAt = (edge: IEdge, which: "near" | "far") => {
            const m = midpoint(edge);
            const length = edge.length();
            return plan.edges.findIndex(
                (e) =>
                    e[which].distanceTo(m) < tolerance &&
                    (which === "far" || Math.abs(e.length - length) < tolerance),
            );
        };
        toolEdgeTo.push(
            ...toolEdges.map((edge) => {
                const at = matchAt(edge, "far");
                return at < 0 ? -1 : plan.edges[at].edgeIndex;
            }),
        );
        // A side wall holds a near-cap edge: it stands for the neighbour across that edge. The
        // far cap holds the far-cap edges: it is the picked face moved. (A side wall holds
        // far-cap edges too, so the near ones are looked for first.)
        toolFaceTo.push(
            ...toolFaces.map((face) => {
                const faceEdges = face.findSubShapes(ShapeTypes.edge) as IEdge[];
                const isCap = face.surface().isPlanar() && isParallel(face, plan.normal);
                for (const edge of faceEdges) {
                    const nearAt = matchAt(edge, "near");
                    if (nearAt >= 0) return isCap ? -1 : plan.edges[nearAt].neighbour;
                }
                return isCap && faceEdges.some((edge) => matchAt(edge, "far") >= 0) ? plan.faceIndex : -1;
            }),
        );
    }
    return {
        shape: built.shape,
        faceAncestors: remapPairs(built.faceAncestors, faceCount, toolFaceTo),
        edgeAncestors: remapPairs(built.edgeAncestors, edgeCount, toolEdgeTo),
    };
}

function isParallel(face: IFace, normal: XYZ): boolean {
    const n = face.normal(0, 0)[1].normalize();
    return n !== undefined && Math.abs(Math.abs(n.dot(normal)) - 1) < 1e-9;
}

function midpoint(edge: IEdge): XYZ {
    return edge.pointAt(0.5 * (edge.firstParameter() + edge.lastParameter()));
}

function keyOf(point: XYZ): string {
    return `${point.x.toFixed(7)},${point.y.toFixed(7)},${point.z.toFixed(7)}`;
}

function remapPairs(pairs: readonly number[], inputCount: number, toolTo: readonly number[]): number[] {
    const out: [number, number][] = [];
    const seen = new Set<string>();
    for (let i = 0; i + 1 < pairs.length; i += 2) {
        const output = pairs[i];
        const from = pairs[i + 1];
        const input = from < inputCount ? from : (toolTo[from - inputCount] ?? -1);
        if (input < 0) continue;
        const key = `${output}:${input}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push([output, input]);
    }
    out.sort((a, b) => a[1] - b[1] || a[0] - b[0]);
    return out.flat();
}
