// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type * as Three from "three";
import type { LineMaterial } from "three/examples/jsm/lines/LineMaterial.js";
import type { LineSegments2 } from "three/examples/jsm/lines/LineSegments2.js";
import type { Point3, ProgramPath } from "./gcodePath";
import { StockSim } from "./stationSim";
import { depthLevels } from "./view3d";

/** Depth in the stock (0 top … 1 bottom) → colour: light wood on top, darker deeper. */
function depthColor(depth: number, out: { r: number; g: number; b: number }) {
    const d = Math.max(0, Math.min(1, depth));
    const a = [0.5, 0.44, 0.38];
    const b = [0.38, 0.31, 0.25];
    const c = [0.24, 0.18, 0.13];
    const k = d < 0.5 ? d * 2 : (d - 0.5) * 2;
    const p = d < 0.5 ? a : b;
    const q = d < 0.5 ? b : c;
    out.r = p[0] + (q[0] - p[0]) * k;
    out.g = p[1] + (q[1] - p[1]) * k;
    out.b = p[2] + (q[2] - p[2]) * k;
}

/** How often (ms) the cut is put into the mesh: normals over the whole stock are not free. */
const MESH_EVERY_MS = 120;
/** The preview («Прогон»): the whole program in about this many seconds. */
const PREVIEW_SECONDS = 25;

/**
 * The job in real 3D (WebGL): the stock as a height map the cut eats into — following the real
 * tool while the machine works, or by itself as a preview («Прогон») before — lit and coloured by
 * depth; the path still to go as lines coloured by depth; the cutter where it is. A finger turns
 * the view, two fingers (or the wheel) zoom, a double tap puts it back.
 */
export class Stock3D {
    readonly el: HTMLCanvasElement;
    /** Whether WebGL started; if not, the flat view stays. */
    ok = false;
    private three?: typeof Three;
    private renderer?: Three.WebGLRenderer;
    private scene?: Three.Scene;
    private camera?: Three.PerspectiveCamera;
    private world?: Three.Group;
    private mesh?: Three.Mesh;
    private colors?: Float32Array;
    /** The path still to go: fat lines (a few pixels, seen through the stock). */
    private lines?: LineSegments2;
    private lineMat?: LineMaterial;
    /**
     * The path cut into short pieces: the cuts are drawn lying on the stock as it is now (its
     * height map), so turning the view does not slide them off the surface; rapids at their
     * height. Per piece: its segment, ends (x y z ×2), whether a rapid, colour (×2).
     */
    private pieces?: { seg: Int32Array; ends: Float32Array; rapid: Uint8Array; col: Float32Array };
    private pieceCol?: Float32Array;
    /**
     * Only the layer being cut (the path at the tool's height, ±0.6 mm) — all the levels drawn
     * at once merge into one; or the whole path still to go. Kept on the station.
     */
    layerOnly = (() => {
        try {
            return localStorage.getItem("kern3d.station.pathAll") !== "1";
        } catch {
            return true;
        }
    })();

    setLayerOnly(on: boolean) {
        this.layerOnly = on;
        try {
            localStorage.setItem("kern3d.station.pathAll", on ? "0" : "1");
        } catch {}
        this.drawnFrom = -1;
        this.heightsMoved = true;
    }
    private piecePos?: Float32Array;
    private heightsMoved = false;
    /** The first segment drawn now, and the one to draw from at the next update. */
    private drawnFrom = -1;
    private wantFrom = 0;
    private fat?: {
        LineSegments2: typeof import("three/examples/jsm/lines/LineSegments2.js").LineSegments2;
        LineSegmentsGeometry: typeof import("three/examples/jsm/lines/LineSegmentsGeometry.js").LineSegmentsGeometry;
        LineMaterial: typeof import("three/examples/jsm/lines/LineMaterial.js").LineMaterial;
    };
    private cutter?: Three.Group;
    private stock?: StockSim;
    private path?: ProgramPath;
    private dirty = true;
    private meshAt = 0;
    private preview = false;
    private previewSpeed = 0;
    private lastFrame = 0;
    private tool: Point3 = [0, 0, 5];
    /** The view: turn about Z, tilt, distance, and the point looked at. */
    private orbit = { yaw: -0.65, pitch: 0.75, dist: 200, target: [0, 0, 0] as Point3 };
    private home = { ...this.orbit };
    /** Told when the preview starts or ends (the button's label). */
    onPreview?: (running: boolean) => void;

    constructor() {
        this.el = document.createElement("canvas");
        this.el.className = "view3d";
        this.el.style.touchAction = "none";
        void this.init();
    }

    private async init() {
        try {
            const probe = document.createElement("canvas").getContext("webgl2");
            if (!probe) return;
            const THREE = await import("three");
            this.three = THREE;
            const [a, b, c] = await Promise.all([
                import("three/examples/jsm/lines/LineSegments2.js"),
                import("three/examples/jsm/lines/LineSegmentsGeometry.js"),
                import("three/examples/jsm/lines/LineMaterial.js"),
            ]);
            this.fat = {
                LineSegments2: a.LineSegments2,
                LineSegmentsGeometry: b.LineSegmentsGeometry,
                LineMaterial: c.LineMaterial,
            };
            const r = new THREE.WebGLRenderer({ canvas: this.el, antialias: true });
            r.setPixelRatio(Math.min(2, devicePixelRatio));
            this.renderer = r;
            const scene = new THREE.Scene();
            scene.background = new THREE.Color(0x17181c);
            scene.add(new THREE.HemisphereLight(0xf1f3f5, 0x3b3125, 0.95));
            const sun = new THREE.DirectionalLight(0xffffff, 1.5);
            sun.position.set(-1, -2, 3);
            scene.add(sun);
            const rim = new THREE.DirectionalLight(0x9ec5ff, 0.45);
            rim.position.set(2, 3, 1.5);
            scene.add(rim);
            this.scene = scene;
            const cam = new THREE.PerspectiveCamera(32, 1, 0.1, 100000);
            cam.up.set(0, 0, 1);
            this.camera = cam;
            this.touch();
            this.ok = true;
            if (this.path) this.build();
        } catch {
            this.ok = false;
        }
    }

    /** A new job (or none): fresh stock, its path drawn, the view fitted. */
    setPath(
        path: ProgramPath | undefined,
        lines: readonly string[] = [],
        box?: { min: Point3; max: Point3 },
    ) {
        this.path = path;
        this.lineText = lines;
        this.box = box;
        this.stopPreview();
        if (this.ok) this.build();
    }
    private lineText: readonly string[] = [];
    private box?: { min: Point3; max: Point3 };

    private dispose() {
        if (!this.world || !this.scene) return;
        this.scene.remove(this.world);
        this.world.traverse((o) => {
            const m = o as Three.Mesh;
            m.geometry?.dispose();
            const mat = m.material as Three.Material | Three.Material[] | undefined;
            if (Array.isArray(mat)) for (const x of mat) x.dispose();
            else mat?.dispose();
        });
        this.world = undefined;
        this.mesh = undefined;
        this.lines = undefined;
        this.lineMat = undefined;
        this.cutter = undefined;
        this.stock = undefined;
    }

    private build() {
        const THREE = this.three;
        if (!THREE || !this.scene) return;
        this.dispose();
        const p = this.path;
        if (!p || p.segments.length === 0) {
            this.dirty = true;
            return;
        }
        const world = new THREE.Group();
        this.world = world;
        this.scene.add(world);
        const stock = new StockSim(p, this.lineText, this.box);
        this.stock = stock;
        const s = stock.sim;
        const st = s.stock;
        // the top: a height map, coloured by depth
        const g = new THREE.PlaneGeometry(st.width, st.height, s.cols - 1, s.rows - 1);
        g.translate(st.minX + st.width / 2, st.minY + st.height / 2, 0);
        this.colors = new Float32Array(s.cols * s.rows * 3);
        g.setAttribute("color", new THREE.BufferAttribute(this.colors, 3));
        this.mesh = new THREE.Mesh(
            g,
            new THREE.MeshStandardMaterial({
                vertexColors: true,
                roughness: 0.8,
                side: THREE.DoubleSide,
                polygonOffset: true,
                polygonOffsetFactor: 1,
                polygonOffsetUnits: 2,
            }),
        );
        world.add(this.mesh);
        // the sides and the bottom
        const thick = Math.max(0.01, st.top - st.bottom);
        world.add(
            new THREE.Mesh(
                new THREE.BoxGeometry(st.width, st.height, thick * 0.999).translate(
                    st.minX + st.width / 2,
                    st.minY + st.height / 2,
                    st.bottom + (thick * 0.999) / 2,
                ),
                [
                    ...[0, 1, 2, 3].map(
                        () => new THREE.MeshStandardMaterial({ color: 0x6e5a48, roughness: 0.9 }),
                    ),
                    new THREE.MeshBasicMaterial({ visible: false }),
                    new THREE.MeshStandardMaterial({ color: 0x3d2f24, roughness: 0.9 }),
                ],
            ),
        );
        // the table under it, and the work zero
        const span = Math.max(st.width, st.height) * 1.6;
        const step = span > 400 ? 50 : span > 100 ? 10 : 5;
        const grid = new THREE.GridHelper(
            Math.ceil(span / step) * step,
            Math.ceil(span / step),
            0x4a5058,
            0x2c3036,
        );
        grid.rotation.x = Math.PI / 2;
        grid.position.set(st.minX + st.width / 2, st.minY + st.height / 2, st.bottom - 0.05);
        world.add(grid);
        const axes = new THREE.AxesHelper(Math.max(5, Math.min(st.width, st.height) * 0.15));
        axes.position.set(0, 0, st.top + 0.03);
        world.add(axes);
        // the path: every segment, drawn from the one being cut on (the part done is in the stock)
        const levels = depthLevels(p);
        const colour = new THREE.Color();
        // short pieces along the cuts (about a millimetre; longer on a huge program)
        let cutLength = 0;
        for (const seg of p.segments)
            if (!seg.rapid) cutLength += Math.hypot(seg.to[0] - seg.from[0], seg.to[1] - seg.from[1]);
        const piece = Math.max(1, s.cell * 3, cutLength / 150_000);
        const segOf: number[] = [];
        const ends: number[] = [];
        const rapidOf: number[] = [];
        const cols: number[] = [];
        p.segments.forEach((seg, i) => {
            if (seg.rapid) colour.setRGB(0.42, 0.45, 0.5);
            else {
                let best = levels[0];
                for (const l of levels)
                    if (Math.abs(l.z - seg.to[2]) < Math.abs(best.z - seg.to[2])) best = l;
                // «hsl(200 90% 65%)» (many depths) is CSS the colour parser does not read: by hand
                const hsl = /hsl\(\s*([\d.]+)\s+([\d.]+)%\s+([\d.]+)%/.exec(best?.colour ?? "");
                if (hsl) colour.setHSL(Number(hsl[1]) / 360, Number(hsl[2]) / 100, Number(hsl[3]) / 100);
                else colour.set(best?.colour ?? "#4fd1ff");
            }
            if (seg.rapid) {
                segOf.push(i);
                ends.push(...seg.from, ...seg.to);
                rapidOf.push(1);
                cols.push(colour.r, colour.g, colour.b, colour.r, colour.g, colour.b);
                return;
            }
            const flat = Math.hypot(seg.to[0] - seg.from[0], seg.to[1] - seg.from[1]);
            if (flat < 1e-6) return; // a plunge: lying on the surface it is a point
            const k = Math.max(1, Math.ceil(flat / piece));
            for (let j = 0; j < k; j++) {
                const a = j / k;
                const b = (j + 1) / k;
                segOf.push(i);
                ends.push(
                    seg.from[0] + (seg.to[0] - seg.from[0]) * a,
                    seg.from[1] + (seg.to[1] - seg.from[1]) * a,
                    0,
                    seg.from[0] + (seg.to[0] - seg.from[0]) * b,
                    seg.from[1] + (seg.to[1] - seg.from[1]) * b,
                    0,
                );
                rapidOf.push(0);
                cols.push(colour.r, colour.g, colour.b, colour.r, colour.g, colour.b);
            }
        });
        this.pieces = {
            seg: Int32Array.from(segOf),
            ends: Float32Array.from(ends),
            rapid: Uint8Array.from(rapidOf),
            col: Float32Array.from(cols),
        };
        this.piecePos = new Float32Array(ends.length);
        this.pieceCol = new Float32Array(cols.length);
        const fat = this.fat!;
        // on the surface: hidden behind the stock where it really is behind it
        this.lineMat = new fat.LineMaterial({
            vertexColors: true,
            linewidth: 2.5,
            transparent: true,
            opacity: 0.95,
        });
        this.lineMat.resolution.set(Math.max(1, this.size[0]), Math.max(1, this.size[1]));
        this.lines = new fat.LineSegments2(new fat.LineSegmentsGeometry(), this.lineMat);
        this.lines.renderOrder = 2;
        world.add(this.lines);
        this.drawnFrom = -1;
        this.wantFrom = 0;
        this.updateLines();
        // the cutter: a cylinder of its diameter, a shank above, a glow at the tip
        this.cutter = new THREE.Group();
        world.add(this.cutter);
        this.shapeCutter(stock.tools[0]?.diameter ?? 3);
        this.applyHeights(true);
        this.fit();
        this.dirty = true;
    }

    private cutterD = 0;
    private shapeCutter(d: number) {
        const THREE = this.three;
        const c = this.cutter;
        if (!THREE || !c || d === this.cutterD) return;
        this.cutterD = d;
        for (const o of [...c.children]) {
            c.remove(o);
            const m = o as Three.Mesh;
            m.geometry.dispose();
            (m.material as Three.Material).dispose();
        }
        const flute = Math.max(6, d * 3);
        const body = new THREE.Mesh(
            new THREE.CylinderGeometry(d / 2, d / 2, flute, 24)
                .rotateX(Math.PI / 2)
                .translate(0, 0, flute / 2),
            new THREE.MeshStandardMaterial({ color: 0xe2e6ea, metalness: 0.35, roughness: 0.35 }),
        );
        const shank = new THREE.Mesh(
            new THREE.CylinderGeometry(Math.max(d, 3) / 2, Math.max(d, 3) / 2, 30, 24)
                .rotateX(Math.PI / 2)
                .translate(0, 0, flute + 15),
            new THREE.MeshStandardMaterial({ color: 0xaab1b9, metalness: 0.3, roughness: 0.45 }),
        );
        const glow = new THREE.Mesh(
            new THREE.RingGeometry(d * 0.5, d * 1.4, 32),
            new THREE.MeshBasicMaterial({
                color: 0xff922b,
                transparent: true,
                opacity: 0.55,
                depthWrite: false,
            }),
        );
        glow.position.z = 0.05;
        c.add(body, shank, glow);
    }

    /** The cut into the mesh: heights and depth colours, only the changed cells. */
    private applyHeights(all = false) {
        const sim = this.stock?.sim;
        const mesh = this.mesh;
        const colors = this.colors;
        if (!sim || !mesh || !colors) return;
        const d = all ? { minC: 0, minR: 0, maxC: sim.cols - 1, maxR: sim.rows - 1 } : sim.takeDirty();
        if (!d) return;
        if (all) sim.takeDirty();
        this.heightsMoved = true;
        const pos = mesh.geometry.getAttribute("position") as Three.BufferAttribute;
        const col = mesh.geometry.getAttribute("color") as Three.BufferAttribute;
        const top = sim.stock.top;
        const span = Math.max(1e-6, top - sim.stock.bottom);
        const c = { r: 0, g: 0, b: 0 };
        // PlaneGeometry rows run from +y down: row 0 is the top edge
        for (let r = d.minR; r <= d.maxR; r++)
            for (let cc = d.minC; cc <= d.maxC; cc++) {
                const k = (sim.rows - 1 - r) * sim.cols + cc;
                const z = sim.z[r * sim.cols + cc];
                pos.setZ(k, z);
                depthColor((top - z) / span, c);
                colors[k * 3] = c.r;
                colors[k * 3 + 1] = c.g;
                colors[k * 3 + 2] = c.b;
            }
        pos.needsUpdate = true;
        col.needsUpdate = true;
        mesh.geometry.computeVertexNormals();
        this.dirty = true;
    }

    /**
     * The real tool: where it is on the path (segment, fraction — from the flat view's tracking)
     * and its reported position. The cut follows; a preview running gives way to the job.
     */
    follow(cursor: { index: number; along: number } | undefined, tool: Point3 | undefined) {
        if (tool) this.realTool = tool;
        if (tool && !this.preview) {
            if (tool.some((v, i) => Math.abs(v - this.tool[i]) > 1e-4)) this.dirty = true;
            this.tool = tool;
        }
        if (!cursor || cursor.index < 0 || !this.stock) return;
        if (this.preview || this.previewShown) {
            // the job started: the preview's cut is not the real one
            this.stopPreview();
        }
        this.stock.sim.advanceTo(cursor.index, cursor.along);
        this.setDrawn(cursor.index);
    }

    private setDrawn(index: number) {
        const n = this.path?.segments.length ?? 0;
        this.wantFrom = Math.max(0, Math.min(n, index));
    }

    /** The fat lines from the segment being cut on (rebuilt only when that changed). */
    private updateLines() {
        const l = this.lines;
        const pc = this.pieces;
        const out = this.piecePos;
        const sim = this.stock?.sim;
        if (!l || !pc || !out || !sim) return;
        if (this.wantFrom === this.drawnFrom && !this.heightsMoved) return;
        const from = this.wantFrom;
        this.drawnFrom = from;
        this.heightsMoved = false;
        // the first piece of segment `from` (pieces are in segment order)
        let lo = 0;
        let hi = pc.seg.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (pc.seg[mid] < from) lo = mid + 1;
            else hi = mid;
        }
        // the layer: the height of the cut the tool is on (or comes to next)
        const segs = this.path?.segments ?? [];
        let layer = Number.NaN;
        for (let i = from; i < segs.length; i++)
            if (!segs[i].rapid) {
                layer = Math.min(segs[i].from[2], segs[i].to[2]);
                break;
            }
        const inLayer = (i: number) => {
            if (!this.layerOnly || Number.isNaN(layer)) return true;
            if (pc.rapid[i]) return false;
            const s = segs[pc.seg[i]];
            return Math.abs(Math.min(s.from[2], s.to[2]) - layer) <= 0.6;
        };
        const cols = this.pieceCol!;
        let count = 0;
        {
            const lift = 0.05;
            for (let i = lo; i < pc.seg.length; i++) {
                if (!inLayer(i)) continue;
                const k = i * 6;
                const o = count * 6;
                for (let j = 0; j < 6; j++) cols[o + j] = pc.col[k + j];
                count++;
                if (pc.rapid[i]) {
                    for (let j = 0; j < 6; j++) out[o + j] = pc.ends[k + j];
                    continue;
                }
                out[o] = pc.ends[k];
                out[o + 1] = pc.ends[k + 1];
                out[o + 2] = sim.heightAt(pc.ends[k], pc.ends[k + 1]) + lift;
                out[o + 3] = pc.ends[k + 3];
                out[o + 4] = pc.ends[k + 4];
                out[o + 5] = sim.heightAt(pc.ends[k + 3], pc.ends[k + 4]) + lift;
            }
        }
        l.visible = count > 0;
        if (count > 0) {
            l.geometry.dispose();
            const g = new this.fat!.LineSegmentsGeometry();
            g.setPositions(out.subarray(0, count * 6));
            g.setColors(cols.subarray(0, count * 6));
            l.geometry = g;
        }
        this.dirty = true;
    }

    get previewing(): boolean {
        return this.preview;
    }

    /** The preview stopped where it is (frame by frame, or dragged on the bar); still shown. */
    private paused = false;

    /** Where the preview is: the move it is on, of how many; playing or held. Undefined — none. */
    get previewState(): { index: number; total: number; playing: boolean } | undefined {
        const sim = this.stock?.sim;
        const n = this.path?.segments.length ?? 0;
        if (!sim || n === 0 || (!this.preview && !this.paused && !this.previewShown)) return undefined;
        return { index: Math.min(sim.progress, n), total: n, playing: this.preview };
    }

    /** Play / hold the preview (started if there is none). */
    playPause() {
        if (this.preview) {
            this.preview = false;
            this.paused = true;
            this.onPreview?.(true);
            return;
        }
        if (this.paused || this.previewShown) {
            const sim = this.stock?.sim;
            if (sim?.done) {
                sim.reset();
                this.applyHeights(true);
            }
            this.paused = false;
            this.previewShown = false;
            this.resetAt = 0;
            this.preview = true;
            this.lastFrame = performance.now();
            this.onPreview?.(true);
            return;
        }
        this.togglePreview();
    }

    /** The preview at move `index` (held there): forward cuts on, back starts the cut over. */
    seekPreview(index: number) {
        const sim = this.stock?.sim;
        const n = this.path?.segments.length ?? 0;
        if (!sim || n === 0) return;
        if (!this.preview && !this.paused && !this.previewShown) {
            // not started yet: set it up held at the start
            this.togglePreview();
        }
        this.preview = false;
        this.previewShown = false;
        this.resetAt = 0;
        this.paused = true;
        const target = Math.max(0, Math.min(n, Math.round(index)));
        const back = target < sim.progress;
        sim.seek(target);
        if (back) this.applyHeights(true);
        const tip = sim.tip;
        this.tool = [tip.x, tip.y, tip.z];
        this.setDrawn(sim.progress);
        this.meshAt = 0;
        this.dirty = true;
        this.onPreview?.(true);
    }

    /** A frame on or back: one move (or a few on a long program — about 1/2000 of it). */
    stepPreview(direction: 1 | -1) {
        const st = this.previewState;
        const n = this.path?.segments.length ?? 0;
        const step = Math.max(1, Math.round(n / 2000));
        this.seekPreview((st?.index ?? 0) + direction * step);
    }

    /** «Прогон»: the cut from the start by itself, in about half a minute; again — stop. */
    togglePreview() {
        if (this.preview || this.previewShown || this.paused) {
            this.stopPreview();
            return;
        }
        const st = this.stock;
        const p = this.path;
        if (!st || !p) return;
        let length = 0;
        for (const s of p.segments)
            length += Math.hypot(s.to[0] - s.from[0], s.to[1] - s.from[1], s.to[2] - s.from[2]);
        st.sim.reset();
        this.applyHeights(true);
        this.previewSpeed = Math.max(1, length / PREVIEW_SECONDS);
        this.preview = true;
        this.lastFrame = performance.now();
        this.onPreview?.(true);
    }

    /** The preview over (stopped, or a few seconds after its end): the stock fresh again. */
    private stopPreview() {
        this.resetAt = 0;
        if (!this.preview && !this.previewShown && !this.paused) return;
        this.preview = false;
        this.previewShown = false;
        this.paused = false;
        const sim = this.stock?.sim;
        if (sim) {
            sim.reset();
            this.applyHeights(true);
            this.setDrawn(0);
        }
        this.tool = this.realTool;
        this.dirty = true;
        this.onPreview?.(false);
    }
    /** The finished preview stays a moment before the stock goes back to fresh. */
    private previewShown = false;
    private resetAt = 0;
    private realTool: Point3 = [0, 0, 5];

    /** Called every frame: the preview on, the cut into the mesh now and then, a render if needed. */
    draw() {
        const r = this.renderer;
        if (!r || !this.scene || !this.camera) return;
        const now = performance.now();
        const sim = this.stock?.sim;
        if (this.preview && sim) {
            const dt = Math.min(0.1, (now - this.lastFrame) / 1000);
            sim.advance(this.previewSpeed * dt);
            const tip = sim.tip;
            this.tool = [tip.x, tip.y, tip.z];
            this.setDrawn(sim.progress);
            this.dirty = true;
            if (sim.done) {
                // the end shown 4 s, then the stock fresh again
                this.preview = false;
                this.previewShown = true;
                this.resetAt = now + 4000;
            }
        }
        if (this.resetAt > 0 && now >= this.resetAt) this.stopPreview();
        this.lastFrame = now;
        if (sim && now - this.meshAt > MESH_EVERY_MS) {
            this.meshAt = now;
            this.applyHeights();
            this.updateLines();
        }
        const w = this.el.clientWidth;
        const h = this.el.clientHeight;
        if (w === 0 || h === 0) return;
        if (this.size[0] !== w || this.size[1] !== h) {
            this.size = [w, h];
            r.setSize(w, h, false);
            this.camera.aspect = w / h;
            this.camera.updateProjectionMatrix();
            this.lineMat?.resolution.set(w, h);
            this.dirty = true;
        }
        if (this.cutter && sim) {
            this.cutter.position.set(...this.tool);
            this.shapeCutter(sim.tool.tool?.diameter ?? 3);
        }
        if (!this.dirty) return;
        this.dirty = false;
        this.place();
        r.render(this.scene, this.camera);
    }
    private size = [0, 0];

    private fit() {
        const st = this.stock?.sim.stock;
        if (!st) return;
        const size = Math.max(st.width, st.height, 20);
        this.orbit.target = [st.minX + st.width / 2, st.minY + st.height / 2, (st.top + st.bottom) / 2];
        this.orbit.dist = size * 1.9;
        this.orbit.yaw = -0.65;
        this.orbit.pitch = 0.75;
        this.home = { ...this.orbit, target: [...this.orbit.target] as Point3 };
    }

    private place() {
        const cam = this.camera;
        if (!cam) return;
        const o = this.orbit;
        const cp = Math.cos(o.pitch);
        cam.position.set(
            o.target[0] + o.dist * cp * Math.sin(o.yaw),
            o.target[1] - o.dist * cp * Math.cos(o.yaw),
            o.target[2] + o.dist * Math.sin(o.pitch),
        );
        cam.lookAt(o.target[0], o.target[1], o.target[2]);
    }

    /** One finger turns, two zoom (and move), the wheel zooms, a double tap goes back. */
    private touch() {
        const pts = new Map<number, { x: number; y: number }>();
        let pinch = 0;
        let lastTap = 0;
        this.el.addEventListener("pointerdown", (e) => {
            this.el.setPointerCapture(e.pointerId);
            pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
            if (pts.size === 2) {
                const [a, b] = [...pts.values()];
                pinch = Math.hypot(a.x - b.x, a.y - b.y);
            }
            const now = performance.now();
            if (pts.size === 1 && now - lastTap < 350) {
                this.orbit = { ...this.home, target: [...this.home.target] as Point3 };
                this.dirty = true;
            }
            lastTap = now;
        });
        this.el.addEventListener("pointermove", (e) => {
            const was = pts.get(e.pointerId);
            if (!was) return;
            const now = { x: e.clientX, y: e.clientY };
            pts.set(e.pointerId, now);
            if (pts.size === 1) {
                this.orbit.yaw -= (now.x - was.x) * 0.008;
                this.orbit.pitch = Math.max(0.08, Math.min(1.52, this.orbit.pitch + (now.y - was.y) * 0.008));
            } else if (pts.size === 2) {
                const [a, b] = [...pts.values()];
                const d = Math.hypot(a.x - b.x, a.y - b.y);
                if (pinch > 0) this.zoom(pinch / d);
                pinch = d;
            }
            this.dirty = true;
        });
        const up = (e: PointerEvent) => {
            pts.delete(e.pointerId);
            pinch = 0;
        };
        this.el.addEventListener("pointerup", up);
        this.el.addEventListener("pointercancel", up);
        this.el.addEventListener(
            "wheel",
            (e) => {
                e.preventDefault();
                this.zoom(Math.exp(e.deltaY * 0.001));
            },
            { passive: false },
        );
    }

    private zoom(k: number) {
        const size = this.home.dist;
        this.orbit.dist = Math.max(size * 0.15, Math.min(size * 4, this.orbit.dist * k));
        this.dirty = true;
    }
}
