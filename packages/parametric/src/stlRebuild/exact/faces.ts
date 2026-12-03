// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.
//
// Approach after QymCAD (QymIs Tech, AGPL-3.0), crates/qymcad-kernel (recognise.rs, occt_faces.cpp).

import { type IEdge, type IFace, type IShape, type IWire, Line, Plane, ShapeTypes, XYZ } from "@chili3d/core";
import { cross, dot, normalize, sub, type TriMesh, type Vec3, vertex } from "../mesh";
import { fitPlane } from "../meshfit/fits";
import { basis, type Primitive } from "../primitive";
import { type Boundaries, OPEN } from "./boundary";
import { conicMiss, type EdgeCurve, edgeCurve } from "./curves";
import { conicPoles, polylinePoles, type SplinePoles } from "./edgePoles";
import { type Cut, radialOf, type SeamFrame } from "./seams";

/**
 * THE FACES OF AN EXACT-SURFACE BODY, built with the kernel calls Kern3D has: a face on each
 * region's fitted surface (`faceFromSurface` on a face of that surface, its loops' wires bounding
 * it), its edges an exact line or arc where the two surfaces meet in one and the edge's points show
 * it, else a polyline through the mesh's vertices; beside a region left as mesh, the edge is cut
 * into the mesh's own sides so the triangles there meet it side for side. Edges are built once and
 * shared by the faces on either side.
 */

const xyz = (v: Vec3) => new XYZ({ x: v[0], y: v[1], z: v[2] });

/** What the faces are built from: the mesh, its regions' surfaces, and where they meet. */
export interface FaceInput {
    readonly mesh: TriMesh;
    readonly regions: readonly {
        readonly tris: readonly number[];
        readonly surface: Primitive | undefined;
    }[];
    readonly bounds: Boundaries;
    /** The distance tolerance, mm. */
    readonly tol: number;
    /** The mesh's own chord deflection (`chordDeflection`), mm. */
    readonly sag: number;
}

/** Builds and keeps the edges and faces across the rounds of a build. */
export class FaceBuilder {
    private readonly curves = new Map<number, EdgeCurve>();
    private readonly built = new Map<string, IEdge[]>();
    private readonly sources = new Map<number, IFace | undefined>();
    private cuts: ReadonlyMap<number, readonly Cut[]> = new Map();
    private readonly sideCuts = new Map<string, { t: number; point: Vec3 }[]>();

    constructor(readonly input: FaceInput) {}

    /**
     * The cache key of edge `e`: its curve (`c`) where the regions on both sides stand as faces on
     * their surfaces (`exact`), else the mesh's own sides (`s`).
     */
    edgeKey(e: number, exact: readonly boolean[]): string {
        const [a, b] = this.input.bounds.edges[e].faces;
        const both = a !== OPEN && b !== OPEN && exact[a] && exact[b];
        return `${e}:${both ? "c" : "s"}`;
    }

    /** The kernel edges of boundary edge `e` as its vertices run: its curve (in pieces between cuts), or the mesh's sides. */
    edgeShapes(e: number, exact: readonly boolean[]): IEdge[] | undefined {
        const key = this.edgeKey(e, exact);
        const known = this.built.get(key);
        if (known !== undefined) return known;
        const edge = this.input.bounds.edges[e];
        const made = key.endsWith(":c") ? this.curveEdges(e) : this.segmentEdges(edge.verts, edge.closed);
        if (made !== undefined) this.built.set(key, made);
        return made;
    }

    /** The cuts seams make (`seams.ts`); set before any edge is built. */
    setCuts(cuts: ReadonlyMap<number, readonly Cut[]>): void {
        this.cuts = cuts;
        const bounds = this.input.bounds;
        for (const [e, list] of cuts) {
            const verts = bounds.edges[e].verts;
            for (const c of list) {
                if (c.t <= 0) continue;
                const [a, b] = [verts[c.seg], verts[(c.seg + 1) % verts.length]];
                const key = sideKey(a, b);
                const along = this.sideCuts.get(key) ?? [];
                along.push({ t: a < b ? c.t : 1 - c.t, point: c.point });
                this.sideCuts.set(key, along);
            }
        }
        for (const list of this.sideCuts.values()) list.sort((x, y) => x.t - y.t);
    }

    private curveOf(e: number, pts: Vec3[]): EdgeCurve {
        let curve = this.curves.get(e);
        if (curve === undefined) {
            const edge = this.input.bounds.edges[e];
            const [a, b] = edge.faces.map((f) => this.input.regions[f].surface);
            curve = edgeCurve(a, b, pts, edge.closed, this.input.tol);
            // AN ARC THE MESH'S CHORDS DO NOT SHOW IS NO ARC: a chamfer's edge on a cylinder known by
            // its two ends alone took an ellipse bulging 0.25 mm off its 3.3 mm chord, where the mesh
            // sags by hundredths — the face took twice its triangles and the solid came out wrong
            if (!chordsHold(curve, pts, edge.closed, 3 * this.input.sag + 10 * this.input.tol))
                curve = { kind: "points" };
            this.curves.set(e, curve);
        }
        return curve;
    }

    /** The edge's curve in pieces between its cuts, each through the mesh's own end vertices. */
    private curveEdges(e: number): IEdge[] | undefined {
        const edge = this.input.bounds.edges[e];
        const pts = edge.verts.map((v) => vertex(this.input.mesh, v));
        const curve = this.curveOf(e, pts);
        const out: IEdge[] = [];
        for (const piece of piecesOf(pts, edge.closed, this.cuts.get(e) ?? [], curve)) {
            const made = this.pieceEdge(curve, piece.pts, piece.closed);
            if (made === undefined) return this.segmentEdges(edge.verts, edge.closed);
            out.push(made);
        }
        return out;
    }

    private pieceEdge(curve: EdgeCurve, pts: Vec3[], closed: boolean): IEdge | undefined {
        if (curve.kind === "line" && !closed) {
            const line = shapeFactory.line(xyz(pts[0]), xyz(pts[pts.length - 1]));
            return line.isOk ? line.value : undefined;
        }
        const poles = conicPoles(curve, pts, closed) ?? polylinePoles(pts, closed);
        return poles === undefined ? undefined : splineEdge(poles);
    }

    /** The mesh's sides along the vertices, each shared with the triangle there. */
    private segmentEdges(verts: readonly number[], closed: boolean): IEdge[] | undefined {
        const out: IEdge[] = [];
        const n = closed ? verts.length : verts.length - 1;
        for (let i = 0; i < n; i++) {
            const s = this.side(verts[i], verts[(i + 1) % verts.length]);
            if (s === undefined) return undefined;
            out.push(...s);
        }
        return out;
    }

    /** The straight edges from mesh vertex `a` to `b` — one, or the pieces between the cuts on it — built once. */
    side(a: number, b: number): IEdge[] | undefined {
        const key = sideKey(a, b);
        let pieces = this.built.get(key);
        if (pieces === undefined) {
            const [p, q] = a < b ? [a, b] : [b, a];
            const points = [
                vertex(this.input.mesh, p),
                ...(this.sideCuts.get(key) ?? []).map((c) => c.point),
                vertex(this.input.mesh, q),
            ];
            pieces = [];
            for (let i = 0; i + 1 < points.length; i++) {
                const made = shapeFactory.line(xyz(points[i]), xyz(points[i + 1]));
                if (!made.isOk) return undefined;
                pieces.push(made.value);
            }
            this.built.set(key, pieces);
        }
        return a < b ? pieces : [...pieces].reverse();
    }

    /** A face of the infinite surface the region lies on, for `faceFromSurface` to take its surface from. */
    sourceFace(r: number): IFace | undefined {
        if (this.sources.has(r)) return this.sources.get(r);
        const s = this.input.regions[r].surface;
        let face: IFace | undefined;
        try {
            face =
                s === undefined
                    ? undefined
                    : surfaceFace(s, s.kind === "sphere" ? this.sphereAxis(r) : undefined);
        } catch {
            face = undefined;
        }
        this.sources.set(r, face);
        return face;
    }

    /**
     * The axis a sphere's face is laid about: a zone's own (the normal of its first rim), else square
     * to the way the patch faces, so both poles stand aside of it — a pole at a face's corner split a
     * sliver off it.
     */
    private sphereAxis(r: number): Vec3 {
        const { mesh, bounds, regions } = this.input;
        const loops = bounds.loops[r];
        if (loops.length >= 2) {
            const rim = loops[0].flatMap(([e]) => bounds.edges[e].verts.map((v) => vertex(mesh, v)));
            const plane = rim.length >= 3 ? fitPlane(rim) : undefined;
            if (plane?.kind === "plane") return plane.normal;
        }
        const sum = [0, 0, 0];
        for (const t of regions[r].tris)
            for (let k = 0; k < 3; k++) sum[k] += mesh.normals[3 * t + k] * mesh.areas[t];
        const facing = normalize(sum as unknown as Vec3);
        return basis(Math.hypot(...facing) > 0.5 ? facing : [0, 0, 1])[0];
    }

    /** Where region `r`'s surface starts its angle, from the kernel's own face; undefined for a plane. */
    seamFrame(r: number): SeamFrame | undefined {
        const s = this.input.regions[r].surface;
        if (s === undefined || s.kind === "plane" || s.kind === "free") return undefined;
        const source = this.sourceFace(r);
        if (source === undefined) return undefined;
        const surface = source.surface();
        try {
            const p0 = surface.d0(0, 0);
            const at: Vec3 = [p0.x, p0.y, p0.z];
            const [center, axis] =
                s.kind === "cylinder"
                    ? [s.point, s.axis]
                    : s.kind === "cone"
                      ? [s.apex, s.axis]
                      : s.kind === "torus"
                        ? [s.center, s.axis]
                        : [s.center, this.sphereAxis(r)];
            const x = radialOf(center, axis, at);
            if (s.kind !== "torus") return { center, axis, x };
            const d = sub(at, center);
            const h = dot(d, axis);
            const rho = Math.hypot(d[0] - axis[0] * h, d[1] - axis[1] * h, d[2] - axis[2] * h);
            return { center, axis, x, tube: { major: s.major, start: Math.atan2(h, rho - s.major) } };
        } finally {
            surface.dispose();
        }
    }

    /** The face on region `r`'s surface bounded by its loops; undefined where the kernel builds none. */
    face(r: number, exact: readonly boolean[]): IFace | undefined {
        const source = this.sourceFace(r);
        if (source === undefined) return undefined;
        const wires: { wire: IWire; size: number }[] = [];
        const surface = this.input.regions[r].surface;
        for (const loop of this.input.bounds.loops[r]) {
            const edges: IEdge[] = [];
            for (const [e, forward] of loop) {
                const shapes = this.edgeShapes(e, exact);
                if (shapes === undefined) return undefined;
                edges.push(...(forward ? shapes : [...shapes].reverse()));
            }
            const wire = shapeFactory.wire(edges);
            if (!wire.isOk) return undefined;
            wires.push({ wire: wire.value, size: loopSize(this.loopPoints(loop), surface) });
        }
        // a region with no border at all is its whole surface: a torus, a ball
        if (wires.length === 0) {
            const kind = this.input.regions[r].surface?.kind;
            return kind === "torus" || kind === "sphere" ? (source.clone() as IFace) : undefined;
        }
        // the outer loop first — the kernel takes the first wire for it: on a plane the loop round
        // the most area, on a curved face the longest. (Counted in vertices, a hole drawn in 64 of
        // them beat a plate's outline of four, and the plate's face came out 1.4 to 1.9 times its own.)
        wires.sort((a, b) => b.size - a.size);
        const made = shapeFactory.faceFromSurface(
            wires.map((w) => w.wire),
            source,
        );
        return made.isOk && !made.value.isNull() ? made.value : undefined;
    }

    /** A loop's mesh vertices in the order it walks them. */
    private loopPoints(loop: readonly [number, boolean][]): Vec3[] {
        const { bounds, mesh } = this.input;
        const out: Vec3[] = [];
        for (const [e, forward] of loop) {
            const verts = forward ? bounds.edges[e].verts : [...bounds.edges[e].verts].reverse();
            for (const v of verts) out.push(vertex(mesh, v));
        }
        return out;
    }

    /** Triangle `t` as a flat face on the shared edges of its sides. */
    triangleFace(t: number): IFace | undefined {
        const tri = this.input.mesh.triangles;
        const v = [tri[3 * t], tri[3 * t + 1], tri[3 * t + 2]];
        const edges: IEdge[] = [];
        for (let k = 0; k < 3; k++) {
            const s = this.side(v[k], v[(k + 1) % 3]);
            if (s === undefined) return undefined;
            edges.push(...s);
        }
        const wire = shapeFactory.wire(edges);
        if (!wire.isOk) return undefined;
        const face = shapeFactory.face([wire.value]);
        return face.isOk ? face.value : undefined;
    }

    dispose(): void {
        // a side's edges are kept under the side and under every edge running along it: each once
        const edges = new Set<IEdge>();
        for (const list of this.built.values()) for (const e of list) edges.add(e);
        for (const e of edges) e.dispose();
        for (const f of this.sources.values()) f?.dispose();
        this.built.clear();
        this.sources.clear();
    }
}

/** Whether every chord between the edge's points stays within `reach` of the circle or ellipse at its middle. */
function chordsHold(curve: EdgeCurve, pts: readonly Vec3[], closed: boolean, reach: number): boolean {
    if (curve.kind !== "circle" && curve.kind !== "ellipse") return true;
    const n = closed ? pts.length : pts.length - 1;
    for (let i = 0; i < n; i++) {
        const [a, b] = [pts[i], pts[(i + 1) % pts.length]];
        const middle: Vec3 = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];
        if (conicMiss(curve, middle) > reach) return false;
    }
    return true;
}

/** How big a loop is, to tell the outer one: the area it bounds on a plane, else its length. */
function loopSize(pts: readonly Vec3[], surface: Primitive | undefined): number {
    if (surface?.kind === "plane") {
        const sum = [0, 0, 0];
        for (let i = 0; i < pts.length; i++) {
            const c = cross(pts[i], pts[(i + 1) % pts.length]);
            for (let k = 0; k < 3; k++) sum[k] += c[k];
        }
        return Math.abs(dot(sum as unknown as Vec3, surface.normal)) / 2;
    }
    let length = 0;
    for (let i = 0; i < pts.length; i++) length += Math.hypot(...sub(pts[(i + 1) % pts.length], pts[i]));
    return length;
}

const sideKey = (a: number, b: number) => (a < b ? `${a}-${b}` : `${b}-${a}`);

/**
 * The runs of an edge's points between its cuts: a closed edge with one cut runs round from it back
 * to it, with more it falls into pieces; an open edge falls into pieces at its cuts. A cut point is
 * put on the edge's circle or ellipse (it lies on a chord between two vertices) at its own angle —
 * on the seam still, for a circle about the seam's axis.
 */
function piecesOf(
    pts: readonly Vec3[],
    closed: boolean,
    cuts: readonly Cut[],
    curve: EdgeCurve,
): { pts: Vec3[]; closed: boolean }[] {
    const n = pts.length;
    if (cuts.length === 0) return [{ pts: [...pts], closed }];
    const onCurve = (c: Cut): Vec3 => (c.t <= 0 ? pts[c.seg] : onSeam(curve, c));
    /** The points from cut `from` to cut `to` (or round to `from` again, or to the end). */
    const run = (from: Cut, to: Cut | undefined): Vec3[] => {
        const out: Vec3[] = [onCurve(from)];
        let last: number;
        if (to === undefined) last = closed ? from.seg + n : n - 1;
        else last = to.seg < from.seg || (to.seg === from.seg && to.t <= from.t) ? to.seg + n : to.seg;
        for (let i = from.seg + 1; i <= last; i++) out.push(pts[i % n]);
        if (to !== undefined) out.push(onCurve(to));
        else if (closed) out.push(onCurve(from));
        return dedup(out);
    };
    if (closed) {
        if (cuts.length === 1) {
            const loop = run(cuts[0], undefined);
            return [{ pts: loop.slice(0, -1), closed: true }];
        }
        return cuts.map((c, i) => ({ pts: run(c, cuts[(i + 1) % cuts.length]), closed: false }));
    }
    const start: Cut = { seg: 0, t: 0, point: pts[0] };
    const all = cuts[0].seg === 0 && cuts[0].t <= 0 ? [...cuts] : [start, ...cuts];
    const out: { pts: Vec3[]; closed: boolean }[] = [];
    for (let i = 0; i < all.length; i++) out.push({ pts: run(all[i], all[i + 1]), closed: false });
    return out.filter((p) => p.pts.length >= 2);
}

/** The points without consecutive repeats. */
function dedup(pts: readonly Vec3[]): Vec3[] {
    const out: Vec3[] = [];
    for (const p of pts)
        if (out.length === 0 || Math.hypot(...sub(p, out[out.length - 1])) > 1e-12) out.push(p);
    return out;
}

/**
 * A cut on its edge's circle or ellipse AND on its seam: put on the curve at its own angle, then
 * moved along the curve until the seam's angle is zero. A rim's circle, fitted about the plane's
 * normal, stands a ten-thousandth of a radian off the hole's own axis: put on the circle alone, the
 * cut stood that far off the seam, the mending split the rim a hair from it on the hole's face, and
 * the rim met the plate's edge no more.
 */
function onSeam(curve: EdgeCurve, c: Cut): Vec3 {
    const p = projectOnConic(curve, c.point);
    if (p === undefined || c.angle === undefined || (curve.kind !== "circle" && curve.kind !== "ellipse"))
        return p ?? c.point;
    const n = curve.kind === "circle" ? curve.axis : curve.normal;
    const x =
        curve.kind === "circle"
            ? normalize(sub(sub(p, curve.center), scale(n, dot(sub(p, curve.center), n))))
            : curve.majorDir;
    const y = cross(n, x);
    const [a, b] = curve.kind === "circle" ? [curve.radius, curve.radius] : [curve.major, curve.minor];
    const at = (t: number): Vec3 => [
        curve.center[0] + x[0] * a * Math.cos(t) + y[0] * b * Math.sin(t),
        curve.center[1] + x[1] * a * Math.cos(t) + y[1] * b * Math.sin(t),
        curve.center[2] + x[2] * a * Math.cos(t) + y[2] * b * Math.sin(t),
    ];
    const d = sub(p, curve.center);
    const t0 = Math.atan2(dot(d, y) / b, dot(d, x) / a);
    for (const reach of [1e-3, 1e-2, 0.1]) {
        let [lo, hi] = [t0 - reach, t0 + reach];
        const [flo, fhi] = [c.angle(at(lo)), c.angle(at(hi))];
        if (Math.sign(flo) === Math.sign(fhi) || Math.abs(flo - fhi) > Math.PI) continue;
        for (let i = 0; i < 80; i++) {
            const mid = (lo + hi) / 2;
            if (Math.sign(c.angle(at(mid))) === Math.sign(flo)) lo = mid;
            else hi = mid;
        }
        return at((lo + hi) / 2);
    }
    return p;
}

const scale = (v: Vec3, k: number): Vec3 => [v[0] * k, v[1] * k, v[2] * k];

/** The point of a circle or an ellipse at `p`'s own angle; undefined for any other curve. */
function projectOnConic(c: EdgeCurve, p: Vec3): Vec3 | undefined {
    if (c.kind !== "circle" && c.kind !== "ellipse") return undefined;
    const n = c.kind === "circle" ? c.axis : c.normal;
    const d = sub(p, c.center);
    const h = dot(d, n);
    const flat: Vec3 = [d[0] - n[0] * h, d[1] - n[1] * h, d[2] - n[2] * h];
    if (c.kind === "circle") {
        const u = normalize(flat);
        return [c.center[0] + u[0] * c.radius, c.center[1] + u[1] * c.radius, c.center[2] + u[2] * c.radius];
    }
    const y = cross(c.normal, c.majorDir);
    const t = Math.atan2(dot(flat, y) / c.minor, dot(flat, c.majorDir) / c.major);
    const [a, b] = [c.major * Math.cos(t), c.minor * Math.sin(t)];
    return [
        c.center[0] + c.majorDir[0] * a + y[0] * b,
        c.center[1] + c.majorDir[1] * a + y[1] * b,
        c.center[2] + c.majorDir[2] * a + y[2] * b,
    ];
}

function splineEdge(p: SplinePoles): IEdge | undefined {
    const made = shapeFactory.bspline(
        p.poles.map(xyz),
        p.weights.length > 0 ? p.weights : undefined,
        p.knots,
        p.degree,
    );
    return made.isOk ? made.value : undefined;
}

/** A face of the kernel's lying on the primitive (its surface infinite: only the surface is used). */
export function surfaceFace(s: Primitive, sphereAxis: Vec3 = [0, 0, 1]): IFace | undefined {
    switch (s.kind) {
        case "plane": {
            const origin: Vec3 = [s.normal[0] * s.d, s.normal[1] * s.d, s.normal[2] * s.d];
            const [x] = basis(s.normal);
            const plane = new Plane({ origin: xyz(origin), normal: xyz(s.normal), xvec: xyz(x) });
            const rect = shapeFactory.rect(plane, 1, 1);
            return rect.isOk ? rect.value : undefined;
        }
        case "cylinder":
            return curvedFace(
                shapeFactory.cylinder(xyz(s.axis), xyz(s.point), s.radius, 2 * s.radius + 1).value,
            );
        case "cone": {
            const t = Math.tan(s.angle);
            const at = (h: number): Vec3 => [
                s.apex[0] + s.axis[0] * h,
                s.apex[1] + s.axis[1] * h,
                s.apex[2] + s.axis[2] * h,
            ];
            const solid = shapeFactory.cone(xyz(s.axis), xyz(at(1)), t, 2 * t, 1);
            return solid.isOk ? curvedFace(solid.value) : undefined;
        }
        case "sphere":
            return revolvedFace(s.center, sphereAxis, s.radius, 0, true);
        case "torus":
            return revolvedFace(s.center, s.axis, s.minor, s.major, false);
        default:
            return undefined;
    }
}

/** The face of a primitive solid that is not planar. */
function curvedFace(solid: IShape | undefined): IFace | undefined {
    if (solid === undefined) return undefined;
    for (const f of solid.findSubShapes(ShapeTypes.face) as IFace[]) {
        const surface = f.surface();
        const planar = surface.isPlanar();
        surface.dispose();
        if (!planar) return f;
    }
    return undefined;
}

/**
 * A sphere (`half`: a half circle about the axis through its middle) or a torus (a circle of radius
 * `r` at `major` from the axis) swept round the axis: the kernel takes a circle turned about an axis
 * for the sphere or torus it is.
 */
function revolvedFace(center: Vec3, axis: Vec3, r: number, major: number, half: boolean): IFace | undefined {
    const a = normalize(axis);
    const [x] = basis(a);
    const middle: Vec3 = [center[0] + x[0] * major, center[1] + x[1] * major, center[2] + x[2] * major];
    const normal = cross(a, x);
    const start: Vec3 = [center[0] - a[0] * r, center[1] - a[1] * r, center[2] - a[2] * r];
    const profile = half
        ? shapeFactory.arc(xyz(normal), xyz(middle), xyz(start), 180)
        : shapeFactory.circle(xyz(normal), xyz(middle), r);
    if (!profile.isOk) return undefined;
    const swept = shapeFactory.revolve(
        profile.value,
        new Line({ point: xyz(center), direction: xyz(a) }),
        360,
    );
    if (!swept.isOk) return undefined;
    const faces = swept.value.findSubShapes(ShapeTypes.face) as IFace[];
    return faces[0];
}

/** The unit normal of the face at the point nearest `p`, the way the face looks. */
export function faceNormalAt(face: IFace, p: Vec3, reach: number): Vec3 | undefined {
    const surface = face.surface();
    try {
        const uv = surface.parameter(xyz(p), reach);
        if (uv === undefined) return undefined;
        const [, n] = face.normal(uv.u, uv.v);
        const l = Math.hypot(n.x, n.y, n.z);
        return l > 0 ? [n.x / l, n.y / l, n.z / l] : undefined;
    } finally {
        surface.dispose();
    }
}
