// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.
//
// Approach after QymCAD (QymIs Tech, AGPL-3.0), crates/qymcad-kernel (recognise.rs).

import {
    type IEdge,
    type IFace,
    type IProgress,
    type IShape,
    type IShell,
    type IVertex,
    NoProgress,
    ShapeTypes,
} from "@chili3d/core";
import { solidsOfShells } from "../../commands/meshToSolid";
import { dot, type TriMesh, type Vec3, vertex, weldTriangles } from "../mesh";
import { chordDeflection, meshTolerance, prepareMesh } from "../meshfit/prep";
import { type Region, regionSteps } from "../meshfit/split";
import { type Boundaries, boundaries, OPEN } from "./boundary";
import { FaceBuilder, faceNormalAt } from "./faces";
import { seamCuts } from "./seams";

/**
 * «Точные поверхности»: a body whose faces lie on the exact surfaces the mesh was cut from. The mesh
 * is split into regions on planes, cylinders, cones, spheres and tori (`meshfit`); each region
 * becomes a face on its fitted surface, bounded by the loops of its border; a region without a
 * surface goes in as its triangles; all is sewn and closed into a solid.
 *
 * BUILT IN ROUNDS. A face whose area comes out beyond half to twice its region's — it took a wrong
 * piece of its surface, or the kernel built none — is taken back, its region left as triangles, and
 * the faces beside it built again (their edges along it are now the mesh's sides). And where the
 * shell does not close, the regions at its unmet sides go back to triangles, round by round while
 * fewer sides stay unmet: a region as triangles closes by construction.
 */

export interface ExactBodyOptions {
    /** Times the mesh's own distance tolerance: 1 for a CAD program's mesh, 10–100 for a scan. */
    readonly factor?: number;
    readonly progress?: IProgress;
}

export interface ExactBodyReport {
    /** The body: a solid where the shell closed, else the sewn shell. */
    readonly shape?: IShape;
    readonly regions: number;
    /** Faces on exact surfaces. */
    readonly exactFaces: number;
    /** Triangles left as flat faces. */
    readonly meshTriangles: number;
    /** Share of the mesh's area on exact faces. */
    readonly exactShare: number;
    readonly closed: boolean;
    /** Area share by surface kind of the exact faces, for the diagnostics. */
    readonly byKind: Readonly<Record<string, number>>;
    readonly ms: number;
    readonly error?: string;
}

/** Where the build says what it does (the corpus runs, the tests); nothing by default. */
let EXACT_DEBUG: ((line: string) => void) | undefined;
export function setExactDebug(log: ((line: string) => void) | undefined): void {
    EXACT_DEBUG = log;
}

/**
 * A face whose area falls outside this share of its region's is taken back. QymCAD's comment says
 * half to twice, its code 0.9–1.1, and the code is right: at half to twice a corner sphere kept 1.59
 * times its triangles' area and the solid came out 12 % short (corpus5 corner_lock_body), a face at
 * 1.9 times made another invalid. A face on the right piece of its surface differs from its
 * triangles by their chords' sag alone.
 */
const AREA_RATIO: readonly [number, number] = [0.9, 1.1];
/**
 * At most this many faces — regions on surfaces and triangles of the rest — go into a body: each is
 * a face of the kernel's, and a solid of a hundred thousand traps the kernel when it is meshed for
 * the screen (an STL import keeps a mesh past 100 000 triangles for that). A noisy scan read at a
 * CAD mesh's tolerance falls apart into a face per triangle or two: the tolerance is the cure.
 */
export const MAX_FACES = 20_000;

/** Rounds of taking faces back; rounds of closing the shell. */
const FACE_ROUNDS = 6;
const CLOSE_ROUNDS = 3;

export async function exactSurfaceBody(
    soup: ArrayLike<number>,
    options: ExactBodyOptions = {},
): Promise<ExactBodyReport> {
    const started = Date.now();
    const progress = options.progress ?? NoProgress;
    await progress.report(0, "exact.stage.regions");
    const mesh = weldTriangles(soup);
    const fm = prepareMesh(mesh);
    const tol = meshTolerance(fm, options.factor ?? 1);
    const regions = await drive(regionSteps(fm, tol), progress);
    await progress.report(0.4, "exact.stage.faces");
    progress.throwIfCancelled();
    const refused = tooManyFaces(mesh, regions);
    if (refused !== undefined) return { ...refused, ms: Date.now() - started };
    const regionOf = new Int32Array(mesh.areas.length).fill(-1);
    regions.forEach((r, i) => {
        for (const t of r.tris) regionOf[t] = i;
    });
    const bounds = boundaries(mesh, fm.neighbours, regionOf, regions.length);
    const build = new BodyBuild(mesh, regions, regionOf, bounds, tol.distance);
    try {
        await build.faceRounds(progress);
        await progress.report(0.85, "exact.stage.sew");
        const best = await closeRounds(build, progress);
        await progress.report(1);
        return { ...best.report, shape: best.shape, ms: Date.now() - started };
    } finally {
        build.dispose();
    }
}

/** The refusal of a mesh that falls apart into more than `MAX_FACES` faces; undefined when it does not. */
function tooManyFaces(mesh: TriMesh, regions: readonly Region[]): Omit<ExactBodyReport, "ms"> | undefined {
    const loose = (r: Region) => r.surface === undefined || r.surface.kind === "free";
    const faces = regions.reduce((n, r) => n + (loose(r) ? r.tris.length : 1), 0);
    if (faces <= MAX_FACES) return undefined;
    const areaOf = (r: Region) => r.tris.reduce((s, t) => s + mesh.areas[t], 0);
    const shown = regions.reduce((a, r) => a + (r.tris.length >= 8 && !loose(r) ? areaOf(r) : 0), 0);
    const total = mesh.areas.reduce((a, b) => a + b, 0);
    return {
        regions: regions.length,
        exactFaces: 0,
        meshTriangles: faces,
        exactShare: shown / Math.max(total, 1e-300),
        closed: false,
        byKind: {},
        error: "too many faces",
    };
}

/**
 * ROUND BY ROUND WHILE IT GETS BETTER: an open shell's regions at its unmet sides go back to
 * triangles; a closed one the checker refuses gives back the regions at its refused faces (two
 * slivers of cylinders the sewing could not turn the shell's way: «unorientable»). The best body.
 */
async function closeRounds(build: BodyBuild, progress: IProgress): Promise<Assembled> {
    let best = build.assemble();
    for (let round = 0; round < CLOSE_ROUNDS && !(best.closed && best.valid); round++) {
        progress.throwIfCancelled();
        if (!build.takeBackAt(best.closed ? best.refused : best.free)) break;
        await build.faceRounds(progress);
        const next = build.assemble();
        if (!better(next, best)) {
            next.shape?.dispose();
            break;
        }
        best.shape?.dispose();
        best = next;
    }
    return best;
}

/** One body assembled, with what it says of itself. */
interface Assembled {
    readonly shape?: IShape;
    readonly closed: boolean;
    /** The kernel's checker takes it. */
    readonly valid: boolean;
    /** The middles of the sides no second face meets (an open shell). */
    readonly free: Vec3[];
    /** Points of the faces the checker refuses (a closed solid). */
    readonly refused: Vec3[];
    readonly report: Omit<ExactBodyReport, "ms" | "shape">;
}

/** A closed valid solid beats a closed one, which beats an open one; open ones by fewer unmet sides. */
function better(a: Assembled, b: Assembled): boolean {
    const rank = (x: Assembled) => (x.closed ? (x.valid ? 2 : 1) : 0);
    if (rank(a) !== rank(b)) return rank(a) > rank(b);
    return a.closed ? a.refused.length < b.refused.length : a.free.length < b.free.length;
}

/** Runs the region growing, a repaint and a cancel check between its steps. */
async function drive(steps: Generator<void, Region[]>, progress: IProgress): Promise<Region[]> {
    let last = Date.now();
    for (;;) {
        const next = steps.next();
        if (next.done === true) return next.value;
        if (Date.now() - last >= 100) {
            progress.throwIfCancelled();
            await progress.report(0.2);
            last = Date.now();
        }
    }
}

/** The state of a build across its rounds: which regions stand as faces, and the faces built. */
class BodyBuild {
    readonly exact: boolean[];
    readonly faces: (IFace | undefined)[];
    private dirty: Set<number>;
    private readonly builder: FaceBuilder;
    private readonly area: number[];
    /** The mesh's own chord deflection, mm. */
    private readonly sag: number;

    constructor(
        readonly mesh: TriMesh,
        readonly regions: readonly Region[],
        readonly regionOf: Int32Array,
        readonly bounds: Boundaries,
        readonly tol: number,
    ) {
        this.exact = regions.map((r) => r.surface !== undefined && r.surface.kind !== "free");
        this.faces = regions.map(() => undefined);
        this.dirty = new Set(regions.map((_, i) => i).filter((i) => this.exact[i]));
        this.sag = chordDeflection(prepareMesh(mesh));
        this.builder = new FaceBuilder({
            mesh,
            regions,
            bounds,
            tol,
            sag: this.sag,
        });
        // the borders cut where the seams of the faces round their axes will run (`seams.ts`)
        const frames = regions.map((_, r) => (this.exact[r] ? this.builder.seamFrame(r) : undefined));
        this.builder.setCuts(seamCuts(mesh, bounds, frames));
        this.area = regions.map((r) => r.tris.reduce((a, t) => a + mesh.areas[t], 0));
    }

    /** Faces built for the regions marked dirty, wrong ones taken back, until none is wrong. */
    async faceRounds(progress: IProgress): Promise<void> {
        for (let round = 0; round < FACE_ROUNDS && this.dirty.size > 0; round++) {
            const back: number[] = [];
            let done = 0;
            let last = Date.now();
            for (const r of this.dirty) {
                if (Date.now() - last >= 100) {
                    progress.throwIfCancelled();
                    await progress.report(0.4 + (0.45 * done) / this.dirty.size);
                    last = Date.now();
                }
                done++;
                this.faces[r]?.dispose();
                this.faces[r] = this.exact[r] ? this.checkedFace(r) : undefined;
                if (this.exact[r] && this.faces[r] === undefined) {
                    this.exact[r] = false;
                    back.push(r);
                }
            }
            this.dirty = this.neighboursOf(back);
        }
        this.dirty.clear();
    }

    /** The region's face, oriented out of the body, or undefined where it is wrong. */
    private checkedFace(r: number): IFace | undefined {
        let face: IFace | undefined;
        const kind = this.regions[r].surface?.kind;
        try {
            face = this.builder.face(r, this.exact);
        } catch (e) {
            EXACT_DEBUG?.(`region ${r} ${kind}: the kernel threw ${e}`);
            return undefined;
        }
        if (face === undefined) {
            EXACT_DEBUG?.(`region ${r} ${kind}: no face`);
            return undefined;
        }
        // a face round its axis comes with its seam laid by the kernel's own mending, its edges'
        // curves on the surface not yet agreeing with them: mended once more, it checks
        if (!face.checkShape()) {
            const mended = face.fixShape(Math.max(this.tol, 1e-6));
            face.dispose();
            if (mended.shapeType !== ShapeTypes.face || !mended.checkShape()) {
                EXACT_DEBUG?.(
                    `region ${r} ${kind}: invalid face, mended ${mended.shapeType} ${mended.checkShape()}`,
                );
                return undefined;
            }
            face = mended as IFace;
        }
        const ratio = face.area() / Math.max(this.area[r], 1e-300);
        if (!(ratio >= AREA_RATIO[0] && ratio <= AREA_RATIO[1])) {
            EXACT_DEBUG?.(`region ${r} ${kind}: area ${face.area()} for ${this.area[r]}`);
            face.dispose();
            return undefined;
        }
        if (ratio < 0.9 || ratio > 1.1)
            EXACT_DEBUG?.(`region ${r} ${kind}: kept at area ratio ${ratio.toFixed(3)}`);
        const [p, n] = this.widest(r);
        const along = faceNormalAt(face, p, Math.max(this.mesh.size * 0.01, 10 * this.tol));
        if (along !== undefined && dot(along, n) < 0) face.reserve();
        return face;
    }

    /** The middle and normal of the region's widest triangle. */
    private widest(r: number): [Vec3, Vec3] {
        let best = this.regions[r].tris[0];
        for (const t of this.regions[r].tris) if (this.mesh.areas[t] > this.mesh.areas[best]) best = t;
        const tri = this.mesh.triangles;
        const [a, b, c] = [0, 1, 2].map((k) => vertex(this.mesh, tri[3 * best + k]));
        const n = this.mesh.normals;
        return [
            [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3],
            [n[3 * best], n[3 * best + 1], n[3 * best + 2]],
        ];
    }

    /** The exact regions sharing an edge with any of `rs` (their edges along them change). */
    private neighboursOf(rs: readonly number[]): Set<number> {
        const out = new Set<number>();
        const changed = new Set(rs);
        for (const e of this.bounds.edges) {
            const [a, b] = e.faces;
            if (b === OPEN) continue;
            if (changed.has(a) && this.exact[b]) out.add(b);
            if (changed.has(b) && this.exact[a]) out.add(a);
        }
        return out;
    }

    /** The faces and the triangles of the regions left as mesh, sewn and closed where they close. */
    assemble(): Assembled {
        const all: IFace[] = [];
        for (let r = 0; r < this.regions.length; r++) {
            const f = this.exact[r] ? this.faces[r] : undefined;
            if (f !== undefined) {
                all.push(f);
                continue;
            }
            for (const t of this.regions[r].tris) {
                const tf = this.builder.triangleFace(t);
                if (tf !== undefined) all.push(tf);
            }
        }
        // SEWN WITH CUTTING: a face round its axis gets its seam from the kernel's mending, which
        // splits the edges it crosses on that face alone — the face beside keeps the edge whole, and
        // only a sewing that cuts edges at the other side's vertices pairs them (the shells' own
        // sewing left four sides of a slanted cylinder's wall unmet). Every edge ends at the mesh's
        // own vertices, so its 1e-6 is enough; the shells' sewing at the model's tolerance is the
        // second try.
        let sewn: IShape | undefined;
        const cut = shapeFactory.sewing(all);
        if (cut.isOk && shellsOf(cut.value).every((s) => s.isClosed())) sewn = cut.value;
        else {
            if (cut.isOk) cut.value.dispose();
            const shell = shapeFactory.shell(all);
            if (!shell.isOk)
                return { closed: false, valid: false, free: [], refused: [], report: this.report(false) };
            sewn = shell.value.shellSewing(Math.max(this.tol, 1e-6));
            // AND LAST AT THE MESH'S OWN SAG: an edge the mending laid again from its curve on the
            // surface stands off its twin by a chord's sag (0.1 mm on a coarse idler, nine sides
            // unmet); taken only where it closes the shell
            if (!shellsOf(sewn).every((s) => s.isClosed())) {
                const wide = shell.value.shellSewing(Math.max(3 * this.sag, 10 * this.tol));
                if (shellsOf(wide).every((s) => s.isClosed())) sewn = wide;
                else wide.dispose();
            }
        }
        const shells = shellsOf(sewn);
        if (shells.length > 0 && shells.every((s) => s.isClosed())) {
            // the sewing turns every face the way its first one looks: a body sewn inside out
            // closes all the same, its volume negative — turned over, it is the solid
            let solid = solidsOfShells(shells);
            if (solid === undefined) {
                for (const s of shells) s.reserve();
                solid = solidsOfShells(shells);
            }
            if (solid !== undefined) {
                const checked = this.mended(solid);
                const valid = checked.checkShape();
                const refused = valid ? [] : refusedFacePoints(checked);
                return { shape: checked, closed: true, valid, free: [], refused, report: this.report(true) };
            }
        }
        return {
            shape: sewn,
            closed: false,
            valid: false,
            free: freeEdgeMiddles(sewn),
            refused: [],
            report: this.report(false),
        };
    }

    /**
     * A closed solid the checker refuses, mended (ShapeFix) where that makes it one it takes and keeps
     * its volume: a triangle face with a side 3e-7 mm long beside a seam's cut was «unorientable»,
     * and the mending merged it away.
     */
    private mended(solid: IShape): IShape {
        if (solid.checkShape()) return solid;
        const fixed = solid.fixShape(Math.max(this.tol, 1e-6));
        const kept =
            fixed.shapeType === ShapeTypes.solid &&
            fixed.checkShape() &&
            Math.abs(fixed.volume() - solid.volume()) <= 1e-6 * Math.abs(solid.volume());
        if (!kept) {
            if (fixed !== solid) fixed.dispose();
            return solid;
        }
        solid.dispose();
        return fixed;
    }

    /** The exact regions at the unmet sides go back to triangles; whether any did. */
    takeBackAt(free: readonly Vec3[]): boolean {
        const back = new Set<number>();
        // a side is unmet where two regions' faces should meet: by a border; a seam the kernel
        // laid across a face round its axis runs inside one region, far from any
        const reach = Math.max(20 * this.tol, 3 * this.sag, this.mesh.size * 2e-3);
        const near = borderFinder(this.mesh, this.bounds, reach);
        for (const q of free) {
            for (const r of near(q)) if (r !== OPEN && this.exact[r]) back.add(r);
        }
        EXACT_DEBUG?.(
            `unmet sides ${free.length} ${free.map((q) => q.map((x) => x.toFixed(3)).join(" ")).join("; ")}: back to triangles ${[...back].join(",")}`,
        );
        for (const r of back) {
            this.exact[r] = false;
            this.faces[r]?.dispose();
            this.faces[r] = undefined;
        }
        this.dirty = this.neighboursOf([...back]);
        return back.size > 0;
    }

    report(closed: boolean): Omit<ExactBodyReport, "ms"> {
        let total = 0;
        let exactArea = 0;
        let exactFaces = 0;
        let meshTriangles = 0;
        const byKind: Record<string, number> = {};
        this.regions.forEach((r, i) => {
            total += this.area[i];
            if (this.exact[i] && this.faces[i] !== undefined) {
                exactArea += this.area[i];
                exactFaces++;
                const k = r.surface?.kind ?? "free";
                byKind[k] = (byKind[k] ?? 0) + this.area[i];
            } else meshTriangles += r.tris.length;
        });
        for (const k of Object.keys(byKind)) byKind[k] /= Math.max(total, 1e-300);
        return {
            regions: this.regions.length,
            exactFaces,
            meshTriangles,
            exactShare: exactArea / Math.max(total, 1e-300),
            closed,
            byKind,
        };
    }

    dispose(): void {
        for (const f of this.faces) f?.dispose();
        this.builder.dispose();
    }
}

/** The corners of the faces the kernel's checker refuses: they lie on the regions' borders. */
function refusedFacePoints(shape: IShape): Vec3[] {
    const faces = shape.findSubShapes(ShapeTypes.face);
    const out: Vec3[] = [];
    for (const bad of shape.checkFaces().filter((f) => !f.isValid)) {
        for (const v of faces[bad.index]?.findSubShapes(ShapeTypes.vertex) ?? []) {
            const p = (v as IVertex).point();
            out.push([p.x, p.y, p.z]);
        }
    }
    return out;
}

/** The shells of a sewn shape; a lone face (a whole torus or ball) made a shell of its own. */
function shellsOf(shape: IShape): IShell[] {
    const shells = shape.findSubShapes(ShapeTypes.shell) as IShell[];
    if (shells.length > 0) return shells;
    const faces = shape.findSubShapes(ShapeTypes.face) as IFace[];
    const made = faces.length > 0 ? shapeFactory.shell(faces) : undefined;
    return made?.isOk ? [made.value] : [];
}

/** The middles of the sides of `shape` no second face meets (seams included: the caller tells them apart). */
function freeEdgeMiddles(shape: IShape): Vec3[] {
    const count = new Map<string, { n: number; at: Vec3 }>();
    for (const face of shape.findSubShapes(ShapeTypes.face)) {
        for (const e of face.findSubShapes(ShapeTypes.edge) as IEdge[]) {
            const p = e.pointAt((e.firstParameter() + e.lastParameter()) / 2);
            const key = `${p.x.toFixed(4)},${p.y.toFixed(4)},${p.z.toFixed(4)}`;
            const entry = count.get(key);
            if (entry === undefined) count.set(key, { n: 1, at: [p.x, p.y, p.z] });
            else entry.n++;
        }
    }
    return [...count.values()].filter((x) => x.n === 1).map((x) => x.at);
}

/**
 * The regions whose border passes within `reach` of a point: points every `reach` along every
 * border, in a grid of cells `reach` wide.
 */
function borderFinder(mesh: TriMesh, bounds: Boundaries, reach: number): (q: Vec3) => number[] {
    const grid = new Map<string, { at: Vec3; faces: [number, number] }[]>();
    const cellOf = (p: Vec3) => p.map((x) => Math.floor(x / reach));
    const put = (at: Vec3, faces: [number, number]) => {
        const k = cellOf(at).join(",");
        const list = grid.get(k);
        if (list === undefined) grid.set(k, [{ at, faces }]);
        else list.push({ at, faces });
    };
    for (const e of bounds.edges) {
        const n = e.closed ? e.verts.length : e.verts.length - 1;
        for (let i = 0; i < n; i++) {
            const a = vertex(mesh, e.verts[i]);
            const b = vertex(mesh, e.verts[(i + 1) % e.verts.length]);
            const steps = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]) / reach));
            for (let s = 0; s <= steps; s++) {
                const k = s / steps;
                put([a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k], e.faces);
            }
        }
    }
    return (q) => {
        const [i, j, k] = cellOf(q);
        const out = new Set<number>();
        for (let a = -1; a <= 1; a++)
            for (let b = -1; b <= 1; b++)
                for (let c = -1; c <= 1; c++)
                    for (const p of grid.get(`${i + a},${j + b},${k + c}`) ?? [])
                        if (Math.hypot(p.at[0] - q[0], p.at[1] - q[1], p.at[2] - q[2]) <= reach)
                            for (const f of p.faces) out.add(f);
        return [...out];
    };
}
