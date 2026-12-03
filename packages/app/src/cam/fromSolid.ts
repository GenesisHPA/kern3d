// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import ClipperLib from "clipper-lib";
import type { CamTool } from "./camTools";
import { offsetRegion, type Pt, ringArea } from "./offset";
import type { CamOperation } from "./toolpath";

/**
 * A solid read as a 2.5D part, the way a milling job is made from a model: the faces looking
 * straight up are the floors (the top, the steps, the pockets' bottoms); sliced at each floor's
 * height, the part is areas of constant depth. Going down level by level, each level's area —
 * everything at that height or lower, open steps let out past the part's edge — is a pocket
 * from the level above to this one; the holes right through and the outline are cut through the
 * whole thickness. Faces that are neither flat nor upright (slopes, fillets) are noted: those
 * need 3D machining.
 */

/** The solid's triangles in world mm, grouped by face (the ranges index into `index`). */
export interface SolidMesh {
    position: ArrayLike<number>;
    index: ArrayLike<number>;
    faces: { start: number; count: number }[];
}

export interface SolidLevel {
    /** Height of the floor, mm, in the model (world Z). */
    z: number;
    /** Everything at that height or lower (the part's outline, holes as islands-to-cut). */
    region: Pt[][];
    /** Where the part is higher than this level (seen from above): never to be cut at it. */
    blocked: Pt[][];
}

export interface SolidReading {
    /** The part's box in the model (world mm). */
    min: [number, number, number];
    max: [number, number, number];
    /** The part seen from above: outer outline(s) and the holes through, as a region. */
    outline: Pt[][];
    /** Holes right through (rings). */
    holes: Pt[][];
    /** The floors below the top, highest first. */
    levels: SolidLevel[];
    /** Faces the reading leaves out: sloped or curved and taller than an edge (need 3D machining). */
    other: number;
    /**
     * The edges broken on this side (chamfers, small rounds up to 2 mm tall — done with an angled
     * cutter): at each height, the sharp edge's line (where the wall meets the level's plane,
     * open or closed), the break's width across the top and its slope (degrees from horizontal).
     */
    edges: SolidEdge[];
    /** Where the curved faces are (troughs, domes — 3D work), seen from above; empty if none. */
    curved: Pt[][];
    /** Of the curved faces' area, the share sloping less than 30° (gentle: a ball's work). */
    curvedGentle: number;
    /** The curved faces' height span, mm. */
    curvedSpan: number;
}

export interface SolidEdge {
    z: number;
    width: number;
    angle: number;
    lines: Pt[][];
}

/** How tall a broken edge (chamfer, round) can be and still be one, mm. */
const EDGE_MAX = 2.05;

const SCALE = 10000;
type IntPath = { X: number; Y: number }[];
const toInt = (rings: readonly Pt[][]): IntPath[] =>
    rings
        .filter((r) => r.length >= 3)
        .map((r) => r.map((p) => ({ X: Math.round(p.x * SCALE), Y: Math.round(p.y * SCALE) })));
const fromInt = (paths: IntPath[]): Pt[][] =>
    paths.map((r) => r.map((p) => ({ x: p.X / SCALE, y: p.Y / SCALE })));

function boolean(a: readonly Pt[][], b: readonly Pt[][], type: number): Pt[][] {
    const c = new ClipperLib.Clipper();
    c.AddPaths(toInt(a), ClipperLib.PolyType.ptSubject, true);
    if (b.length > 0) c.AddPaths(toInt(b), ClipperLib.PolyType.ptClip, true);
    const out: IntPath[] = [];
    c.Execute(type, out, ClipperLib.PolyFillType.pftNonZero, ClipperLib.PolyFillType.pftNonZero);
    // without the slivers of no area a wall seen edge-on leaves (a hole's wall under a level)
    return fromInt(out).filter((r) => Math.abs(ringArea(r)) > SLIVER_AREA);
}

/** A ring of less area than this, mm², is a sliver (a Ø0.1 mm hole is 0.008). */
const SLIVER_AREA = 1e-3;

/** The union of rings (any orientation counts as inside). */
export function union(rings: readonly Pt[][], more: readonly Pt[][] = []): Pt[][] {
    return boolean(rings, more, ClipperLib.ClipType.ctUnion);
}

/** Where both `a` and `b` are. */
function intersect2(a: readonly Pt[][], b: readonly Pt[][]): Pt[][] {
    return boolean(a, b, ClipperLib.ClipType.ctIntersection);
}

/** `a` without `b`. */
export function difference(a: readonly Pt[][], b: readonly Pt[][]): Pt[][] {
    return boolean(a, b, ClipperLib.ClipType.ctDifference);
}

/** Closes hairline gaps between faces' triangles (and drops slivers): out a touch and back. */
const tidy = (rings: Pt[][]) => offsetRegion(offsetRegion(rings, 0.002), -0.002);

const COS_FLAT = 0.9995; // a normal within ~1.8° of +Z is a floor
const SIN_UPRIGHT = 0.02; // and within ~1.1° of horizontal a wall

/** Reads a solid's triangles as a 2.5D part (see the file's comment). */
export function readSolid(mesh: SolidMesh): SolidReading | undefined {
    const p = mesh.position;
    const idx = mesh.index;
    const min: [number, number, number] = [Infinity, Infinity, Infinity];
    const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < p.length; i += 3)
        for (let k = 0; k < 3; k++) {
            min[k] = Math.min(min[k], p[i + k]);
            max[k] = Math.max(max[k], p[i + k]);
        }
    if (!Number.isFinite(min[0])) return undefined;
    // the part's top seen from above (every face, the highest wins): a face lower than the top
    // over it is covered — a shelf under an overhang is no level to mill down to from above
    const topOf = topMap(p, idx, min, max);
    // covered: over most of it (its middle and the three points halfway to its corners)
    const covered = (tri: Pt[], z: number) => {
        const cx = (tri[0].x + tri[1].x + tri[2].x) / 3;
        const cy = (tri[0].y + tri[1].y + tri[2].y) / 3;
        let n = topOf.at(cx, cy) > z + 0.05 ? 1 : 0;
        for (const q of tri) if (topOf.at((cx + q.x) / 2, (cy + q.y) / 2) > z + 0.05) n++;
        return n >= 3;
    };
    // floors by their height (to 0.01 mm): their triangles seen from above
    const floors = new Map<number, Pt[][]>();
    // every triangle looking up at all (floors, slopes, domes): the part seen from above
    const seen: Pt[][] = [];
    let other = 0;
    const edgeFaces: { zTop: number; width: number; angle: number; tris: Pt[][] }[] = [];
    const curvedTris: Pt[][] = [];
    let curvedArea = 0;
    let gentleArea = 0;
    let curvedLo = Infinity;
    let curvedHi = -Infinity;
    for (const f of mesh.faces) {
        let nz = 0;
        let len = 0;
        let up = true;
        let upright = true;
        let zSum = 0;
        let zLo = Infinity;
        let zHi = -Infinity;
        let slopeSum = 0;
        let slopeLo = 90;
        let faceGentle = 0;
        // its triangles looking up (a face round a lying cylinder looks both up and down)
        const faceUp: Pt[][] = [];
        // the face seen from above: its area and its box (an edge is a narrow strip)
        let planArea = 0;
        let px0 = Infinity;
        let py0 = Infinity;
        let px1 = -Infinity;
        let py1 = -Infinity;
        let slopeHi = 0;
        const tris: Pt[][] = [];
        for (let t = f.start; t + 2 < f.start + f.count; t += 3) {
            const a = idx[t] * 3;
            const b = idx[t + 1] * 3;
            const c = idx[t + 2] * 3;
            const ux = p[b] - p[a];
            const uy = p[b + 1] - p[a + 1];
            const uz = p[b + 2] - p[a + 2];
            const vx = p[c] - p[a];
            const vy = p[c + 1] - p[a + 1];
            const vz = p[c + 2] - p[a + 2];
            const nx = uy * vz - uz * vy;
            const ny = uz * vx - ux * vz;
            const n3 = ux * vy - uy * vx;
            const l = Math.hypot(nx, ny, n3);
            if (l < 1e-12) continue;
            if (n3 / l > 0.01)
                seen.push([
                    { x: p[a], y: p[a + 1] },
                    { x: p[b], y: p[b + 1] },
                    { x: p[c], y: p[c + 1] },
                ]);
            if (n3 / l < COS_FLAT) up = false;
            if (Math.abs(n3 / l) > SIN_UPRIGHT) upright = false;
            nz += n3;
            len += l;
            zSum += p[a + 2] + p[b + 2] + p[c + 2];
            zLo = Math.min(zLo, p[a + 2], p[b + 2], p[c + 2]);
            zHi = Math.max(zHi, p[a + 2], p[b + 2], p[c + 2]);
            const sl = Math.acos(Math.min(1, Math.abs(n3 / l)));
            slopeSum += sl * l;
            if (sl < Math.PI / 6) faceGentle += l;
            if (n3 / l > 0.01)
                faceUp.push([
                    { x: p[a], y: p[a + 1] },
                    { x: p[b], y: p[b + 1] },
                    { x: p[c], y: p[c + 1] },
                ]);
            planArea += Math.abs(n3) / 2;
            px0 = Math.min(px0, p[a], p[b], p[c]);
            px1 = Math.max(px1, p[a], p[b], p[c]);
            py0 = Math.min(py0, p[a + 1], p[b + 1], p[c + 1]);
            py1 = Math.max(py1, p[a + 1], p[b + 1], p[c + 1]);
            slopeLo = Math.min(slopeLo, (sl * 180) / Math.PI);
            slopeHi = Math.max(slopeHi, (sl * 180) / Math.PI);
            tris.push([
                { x: p[a], y: p[a + 1] },
                { x: p[b], y: p[b + 1] },
                { x: p[c], y: p[c + 1] },
            ]);
        }
        if (tris.length === 0) continue;
        if (up && nz > 0) {
            const z = Math.round((zSum / (tris.length * 3)) * 100) / 100;
            const visible = tris.filter((tri) => !covered(tri, z));
            if (visible.length === 0) continue;
            const list = floors.get(z) ?? [];
            list.push(...visible);
            floors.set(z, list);
        } else if (!upright && nz > 0) {
            const span = zHi - zLo;
            const slopeDeg = (slopeSum / len) * (180 / Math.PI);
            // a chamfer: one slope, between 25° and 75°; a small round: from nearly flat to nearly
            // upright — both broken edges, up to 2 mm tall, done with an angled cutter
            const chamfer = slopeHi - slopeLo < 3 && slopeDeg >= 25 && slopeDeg <= 75;
            const round = slopeLo < 20 && slopeHi > 70;
            // narrow from above too: a strip along an edge, not a piece of a wide surface cut
            // into short faces (a lying cylinder's faces are low but wide)
            const along = Math.max(px1 - px0, py1 - py0, 1e-6);
            const narrow = planArea / along <= 2.5;
            if (span <= EDGE_MAX && narrow && (chamfer || round)) {
                // a round is broken as a 45° chamfer as wide as it is tall
                const width = chamfer ? span / Math.tan((slopeDeg * Math.PI) / 180) : span;
                edgeFaces.push({
                    zTop: zHi,
                    width,
                    angle: chamfer ? Math.round(slopeDeg) : 45,
                    tris: faceUp,
                });
            } else {
                // a curved (or sloped) face of its own: 3D work, just there
                other++;
                // only its triangles looking up: one looking down runs the other way round in plan,
                // and in the union it cancelled the one above it (holes in the curved area)
                curvedTris.push(...faceUp);
                curvedArea += len;
                gentleArea += faceGentle;
                curvedLo = Math.min(curvedLo, zLo);
                curvedHi = Math.max(curvedHi, zHi);
            }
        } else if (!upright && faceUp.length > 0) {
            // looking more down than up overall (a whole lying cylinder): its upper half is still
            // a curved surface to machine from this side
            other++;
            curvedTris.push(...faceUp);
            curvedLo = Math.min(curvedLo, zLo);
            curvedHi = Math.max(curvedHi, zHi);
        } // facing down: the other side's
    }
    if (floors.size === 0 && seen.length === 0) return undefined;
    const zs = [...floors.keys()].sort((a, b) => b - a);
    const regionOf = new Map<number, Pt[][]>();
    for (const z of zs) regionOf.set(z, tidy(union(floors.get(z)!)));
    // the part from above: everything looking up; its holes go right through. The faces'
    // triangles meet only roughly where curved faces join (each tessellated on its own): the
    // gaps closed (out 0.05 mm and back), and a «hole» too small or too thin to be one — a sliver
    // between faces — is no hole: cut through, it would go into the part
    const all = offsetRegion(offsetRegion(union(seen), 0.05), -0.05);
    const outer = all.filter((r) => ringArea(r) > 0);
    // a hole is through only if no face of the part lies inside it — one seen from below too
    // (an overhang from the other side has no face looking up, but it is material all the same)
    const centres: number[] = [];
    for (let t = 0; t + 2 < idx.length; t += 3) {
        const a = idx[t] * 3;
        const b = idx[t + 1] * 3;
        const c = idx[t + 2] * 3;
        const nz = (p[b] - p[a]) * (p[c + 1] - p[a + 1]) - (p[b + 1] - p[a + 1]) * (p[c] - p[a]);
        if (Math.abs(nz) < 1e-9) continue; // upright: a hole's own wall
        centres.push((p[a] + p[b] + p[c]) / 3, (p[a + 1] + p[b + 1] + p[c + 1]) / 3);
    }
    const clear = (h: Pt[]) => {
        const inner = offsetRegion([h], -0.3);
        if (inner.length === 0) return true;
        let x0 = Infinity;
        let y0 = Infinity;
        let x1 = -Infinity;
        let y1 = -Infinity;
        for (const q of h) {
            x0 = Math.min(x0, q.x);
            y0 = Math.min(y0, q.y);
            x1 = Math.max(x1, q.x);
            y1 = Math.max(y1, q.y);
        }
        for (let i = 0; i < centres.length; i += 2) {
            const x = centres[i];
            const y = centres[i + 1];
            if (x < x0 || x > x1 || y < y0 || y > y1) continue;
            let inside = false;
            for (const ring of inner) if (inRingPt({ x, y }, ring)) inside = !inside;
            if (inside) return false;
        }
        return true;
    };
    const holes = all
        .filter((r) => ringArea(r) < -0.5)
        .map((r) => [...r].reverse())
        .filter((h) => offsetRegion([h], -0.25).length > 0)
        .filter(clear);
    const levels: SolidLevel[] = [];
    const top = zs[0];
    let below: Pt[][] = [];
    // from the bottom up: each level is its own floors and everything lower
    for (const z of [...zs].reverse()) {
        below = union(below, regionOf.get(z)!);
        if (z < top - 0.005 && z > min[2] + 0.005)
            levels.unshift({ z, region: tidy(below), blocked: topOf.above(z + 0.05) });
    }
    // the broken edges, by height and slope: their band seen from above; the sharp edge is the
    // band's side away from the level's floor (the floor's side is where the break starts)
    const groups = new Map<string, { zTop: number; angle: number; widths: number[]; tris: Pt[][] }>();
    for (const e of edgeFaces) {
        const key = `${Math.round(e.zTop * 20)}|${Math.round(e.angle / 5)}`;
        const g = groups.get(key) ?? { zTop: e.zTop, angle: e.angle, widths: [], tris: [] };
        g.widths.push(e.width);
        g.tris.push(...e.tris);
        groups.set(key, g);
    }
    const edges: SolidEdge[] = [];
    for (const g of groups.values()) {
        const band = offsetRegion(offsetRegion(union(g.tris), 0.02), -0.02);
        const floorZ = zs.find((z) => Math.abs(z - g.zTop) <= 0.06);
        const floor = floorZ === undefined ? [] : offsetRegion(regionOf.get(floorZ)!, 0.04);
        const lines: Pt[][] = [];
        for (const ring of band) {
            const away = ring.map((q) => !floor.some((f) => inRingPt(q, f)));
            if (away.every((x) => x)) {
                lines.push([...ring, ring[0]]);
                continue;
            }
            // open runs along the ring, away from the floor (wrapping round)
            const n = ring.length;
            const startAt = away.findIndex((x) => !x);
            let run: Pt[] = [];
            for (let i = 1; i <= n; i++) {
                const k = (startAt + i) % n;
                if (away[k]) run.push(ring[k]);
                else {
                    if (run.length >= 2) lines.push(run);
                    run = [];
                }
            }
            if (run.length >= 2) lines.push(run);
        }
        const widths = [...g.widths].sort((a, b) => a - b);
        const width = widths[Math.floor(widths.length / 2)];
        if (lines.length > 0 && width > 0.02) edges.push({ z: g.zTop, width, angle: g.angle, lines });
    }
    edges.sort((a, b) => b.z - a.z);
    const curved = curvedTris.length > 0 ? offsetRegion(offsetRegion(union(curvedTris), 0.05), -0.05) : [];
    return {
        min,
        max,
        outline: union(outer),
        holes,
        levels,
        other,
        edges,
        curved,
        curvedGentle: curvedArea > 0 ? gentleArea / curvedArea : 0,
        curvedSpan: Number.isFinite(curvedLo) ? curvedHi - curvedLo : 0,
    };
}

/** Whether a point lies in a ring (even-odd). */
function inRingPt(p: Pt, ring: readonly Pt[]): boolean {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const a = ring[i];
        const b = ring[j];
        if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x)
            inside = !inside;
    }
    return inside;
}

/** A ring that is a circle (within 1 %): its centre and diameter. */
export function circleOf(ring: readonly Pt[]): { x: number; y: number; d: number } | undefined {
    if (ring.length < 8) return undefined;
    let cx = 0;
    let cy = 0;
    for (const q of ring) {
        cx += q.x;
        cy += q.y;
    }
    cx /= ring.length;
    cy /= ring.length;
    const rs = ring.map((q) => Math.hypot(q.x - cx, q.y - cy));
    const r = rs.reduce((a, b) => a + b, 0) / rs.length;
    if (r <= 0 || rs.some((x) => Math.abs(x - r) > r * 0.01 + 0.01)) return undefined;
    // and its area a circle's (a few points equally far from their middle are no circle yet:
    // a 12-gon arc piece passed for a ⌀24.5 hole the helix bored into the part)
    const area = Math.abs(ringArea([...ring]));
    if (Math.abs(area - Math.PI * r * r) > Math.PI * r * r * 0.03) return undefined;
    return { x: cx, y: cy, d: 2 * r };
}

export interface MadeJob {
    /** Where the model's point (x, y, z) lands in the job: (x + dx, y + dy, z + dz). */
    shift: [number, number, number];
    stock: { minX: number; minY: number; width: number; height: number; top: number; bottom: number };
    operations: Omit<CamOperation, "id">[];
    /** What the reading could not do, for a message. */
    notes: ("sloped" | "tooSmall" | "noChamferTool" | "chamferAngle")[];
}

/**
 * The operations for a part read from a solid, in the order machining is done (the shop's
 * rules: all the roughing before any finishing; holes spotted, then drilled, then bored; the
 * finishing after it all; the part cut free of the stock last; within a stage, one tool's work
 * together — fewer changes):
 *  1. roughing — a pocket per level (from the level above, the open sides let out past the
 *     part's edge) leaving 0.2 mm on walls and floor, or the 3D roughing; windows roughed;
 *  2. holes — spotted (a V-bit), drilled where a drill of their size exists, round ones bored in
 *     a helix;
 *  3. finishing — each level's floor and walls (from where its roughing stopped), the windows'
 *     walls, or the 3D finishing;
 *  4. the outline cut out with tabs (it finishes its own wall).
 * The stock is the part's box with a margin round it, its top the part's top (Z 0), the part's
 * corner at (margin, margin).
 */
export function jobFromSolid(
    r: SolidReading,
    tools: readonly CamTool[],
    margin = 8,
    opts: {
        /** Stock above the part's top, faced off first (mm); Z 0 is the stock's top. */
        face?: number;
        /**
         * One setup (the part cut out at the end), or one side of two: A — everything from this
         * side, the outline down to a 1 mm skin, not cut free; B — the part turned over, the rest
         * and the cut-out.
         */
        setup?: "single" | "A" | "B";
        /**
         * Roughing the high-efficiency way (as the handbooks give it for aluminium): a narrow
         * step-over (15 % of the cutter), a deep pass (up to the cutter's diameter, within its
         * flutes), the feed raised for the thinner chip; the first ring in the middle (a slot) in
         * the tool's own steps. Undefined — on.
         */
        hsm?: boolean;
        /**
         * The curved faces' finishing: step-down with a flat cutter, rows with a ball (after a
         * semi-finishing in rows with the flat one), or chosen by the part — gentle surfaces
         * (most under 30°) by the ball (many times faster there, a finer surface), steep ones
         * in steps. Undefined — steps (the ball's rows still leave places uncut on some parts).
         */
        rounds?: "auto" | "steps" | "ball";
        /**
         * The pockets' roughing (each level's, the windows', the smaller cutter's rest) by
         * adaptive clearing instead of rings (`CamOperation.adaptive`). Undefined — adaptive (on by
         * default); false — rings.
         */
        adaptive?: boolean;
    } = {},
): MadeJob {
    const face = Math.max(0, opts.face ?? 0.5);
    // finishing takes a light cut (0.2–0.3 mm across): the chip thins, the feed is raised to
    // keep it — ×1.5 on walls and floors, ×1.8 on the step-down finishing's bands
    const light = (t: CamTool, k: number) => (opts.hsm === false ? {} : { feed: Math.round(t.feed * k) });
    const fast = (t: CamTool) => {
        if (opts.hsm === false) return {};
        const ae = 0.15;
        // the chip thins with a narrow cut: the feed raised to keep it (D / 2√(ae·(D − ae)))
        const thin = Math.min(1.5, 1 / (2 * Math.sqrt(ae * (1 - ae))));
        const reach = t.fluteLength > 0 ? t.fluteLength * 0.9 : t.diameter;
        return {
            stepDown:
                Math.round(Math.max(t.stepDown, Math.min(t.diameter, reach, t.stepDown * 3.3)) * 100) / 100,
            stepOver: Math.round(Math.max(0.1, t.diameter * ae) * 100) / 100,
            feed: Math.round(t.feed * thin),
        };
    };
    const setup = opts.setup ?? "single";
    // adaptive clearing unless turned off (opts.adaptive === false)
    const adaptive = opts.adaptive === false ? {} : { adaptive: true };
    // the stock's top: the part's top plus what the facing takes
    const topZ = r.max[2] + face;
    const shift: [number, number, number] = [margin - r.min[0], margin - r.min[1], -topZ];
    const move = (rings: Pt[][]) =>
        rings.map((ring) => ring.map((q) => ({ x: q.x + shift[0], y: q.y + shift[1] })));
    const thick = r.max[2] - r.min[2] + face;
    const mills = tools
        .filter((t) => t.kind === "flat" && t.diameter > 0)
        .sort((a, b) => b.diameter - a.diameter);
    const drills = tools.filter((t) => t.kind === "drill");
    const spotter = tools.find((t) => t.kind === "vbit" || t.kind === "chamfer");
    const notes: MadeJob["notes"] = [];
    if (r.other > 0) notes.push("sloped");
    // spot drilling only before real drilling
    // the largest flat mill that fits the area (some of it left for its centre)
    const millFor = (region: Pt[][]) =>
        mills.find((t) => offsetRegion(region, -t.diameter / 2 - 0.05).length > 0) ?? undefined;
    const ALLOW = 0.2;
    const base = {
        side: "outside" as const,
        climb: true,
        ramp: true,
        allowance: ALLOW,
        tabs: { count: 0, width: 6, height: 1.5 },
        peck: 0,
        points: [] as Pt[],
        finishPasses: 0,
    };
    type Op = Omit<CamOperation, "id">;
    const roughing: Op[] = [];
    const holes: Op[] = [];
    const finishing: Op[] = [];

    // the holes: drilled (a drill of their size), bored in a helix (round, a cutter fits), or
    // cut round inside (the rest)
    const drillOps = new Map<string, Pt[]>();
    const helixOps = new Map<string, { tool: CamTool; d: number; at: number; points: Pt[] }>();
    const windows: Pt[][] = [];
    // where each hole opens: the floor round it (a hole in a pocket's floor opens at that floor's
    // depth — the pocket is milled down to it first, then the hole from there); 0 — the top
    const openAt = new Map<Pt[], number>();
    const ascending = [...r.levels].sort((a, b) => a.z - b.z);
    for (const h of r.holes) {
        const out = offsetRegion([h], 0.3).find((q) => ringArea(q) > 0);
        const probe = out?.[0];
        let depth = face;
        if (probe)
            for (const l of ascending) {
                let inside = false;
                for (const ring of l.region) if (inRingPt(probe, ring)) inside = !inside;
                if (inside) {
                    depth = topZ - l.z;
                    break;
                }
            }
        openAt.set(h, depth);
    }
    for (const h of r.holes) {
        const c = circleOf(h);
        // drilled only where the tools hold a drill of exactly its size and no cutter bores it
        const borer0 = c && mills.find((t) => t.diameter <= c.d * 0.8);
        const drill = c && !borer0 && drills.find((t) => Math.abs(t.diameter - c.d) <= 0.05);
        if (c && drill) {
            const list = drillOps.get(drill.id) ?? [];
            list.push({ x: c.x + shift[0], y: c.y + shift[1] });
            drillOps.set(drill.id, list);
            continue;
        }
        // the largest cutter that fits (a wide hole is spiralled out to its wall)
        const borer = c && mills.find((t) => t.diameter <= c.d * 0.8);
        if (c && borer) {
            const at = openAt.get(h) ?? 0;
            const key = `${borer.id}|${c.d.toFixed(2)}|${at.toFixed(2)}`;
            const e = helixOps.get(key) ?? { tool: borer, d: c.d, at, points: [] };
            e.points.push({ x: c.x + shift[0], y: c.y + shift[1] });
            helixOps.set(key, e);
            continue;
        }
        windows.push(h);
    }

    // 1. roughing (and, per level, its finishing kept for stage 3)
    // the curved faces only (a trough, a dome): 3D roughing and finishing there, a millimetre round
    // them; the rest of the part is 2.5D as before
    const threeD = r.curved.length > 0;
    const area3d = threeD ? move(offsetRegion(r.curved, 1)) : [];
    if (threeD) {
        const rougher = mills.find((t) => t.diameter <= 6) ?? mills[0];
        if (rougher)
            roughing.push({
                ...base,
                name: "3D черновая",
                kind: "rough3d",
                toolId: rougher.id,
                depth: thick,
                allowance: 0.3,
                rings: area3d,
            });
        // rounds done step-down, as a flat mill does them: fine levels a 0.05 mm cusp apart, each
        // taking only the band the roughing left (no ball mill needed)
        // 3 mm is fine enough for steps on rounds (a smaller one only takes much longer)
        const fine = mills.find((t) => t.diameter <= 3) ?? mills.at(-1);
        const ball = tools.find((t) => t.kind === "ball");
        // auto: the shorter path — steps: a level every ~0.07 mm over the curved faces' height,
        // round their outline about twice each; ball: rows 0.3 mm apart over their area, and
        // waterlines 0.3 mm apart round the steep parts
        const plan = Math.abs(r.curved.reduce((sum, q) => sum + ringArea(q), 0));
        const rim = r.curved.reduce((sum, q) => {
            let l = 0;
            for (let i = 0; i < q.length; i++)
                l += Math.hypot(q[(i + 1) % q.length].x - q[i].x, q[(i + 1) % q.length].y - q[i].y);
            return sum + l;
        }, 0);
        const stepsPath = (r.curvedSpan / 0.07) * rim * 2;
        const ballPath = plan / 0.3 + (r.curvedSpan / 0.3) * rim;
        const byBall =
            ball !== undefined &&
            (opts.rounds === "ball" || (opts.rounds === "auto" && ballPath < stepsPath * 0.8));
        if (byBall && ball && rougher) {
            // gentle surfaces: the roughing's stairs off in rows with the flat cutter (0.15 mm
            // left), then rows with the ball — a fine surface in a fraction of the steps' time
            finishing.push({
                ...base,
                name: "3D получистовая строчками",
                kind: "finish3d",
                toolId: rougher.id,
                depth: thick,
                allowance: 0.15,
                ramp: false,
                stepOver: Math.round(rougher.diameter * 0.35 * 100) / 100,
                rings: area3d,
            });
            finishing.push({
                ...base,
                name: "3D чистовая сферической фрезой",
                kind: "finish3d",
                toolId: ball.id,
                depth: thick,
                allowance: 0,
                ramp: false,
                stepOver: Math.round(Math.max(0.1, ball.diameter * 0.1) * 100) / 100,
                ...light(ball, 1.5),
                rings: area3d,
            });
        } else if (fine && rougher)
            finishing.push({
                ...base,
                name: "3D ступенчатая чистовая",
                kind: "rough3d",
                toolId: fine.id,
                depth: thick,
                allowance: 0,
                ramp: false,
                cusp: 0.05,
                ...light(fine, 1.8),
                band: rougher.stepDown + 0.3 + 0.2,
                roughBefore: { diameter: rougher.diameter, allowance: 0.3, stepDown: rougher.stepDown },
                stepOver: fine.diameter * 0.4,
                rings: area3d,
            });
    }
    // the stock's top faced off first, a cutter's radius past its edges (the largest cutter)
    if (face > 0 && mills[0]) {
        const w0 = r.max[0] - r.min[0] + 2 * margin;
        const h0 = r.max[1] - r.min[1] + 2 * margin;
        roughing.unshift({
            ...base,
            name: `Торцовка ${fmt(face)} мм`,
            kind: "facing",
            toolId: mills[0].id,
            depth: face,
            allowance: 0,
            stepOver: mills[0].diameter * 0.7,
            rings: [
                [
                    { x: 0, y: 0 },
                    { x: w0, y: 0 },
                    { x: w0, y: h0 },
                    { x: 0, y: h0 },
                ],
            ],
        });
    }
    let above = face;
    r.levels.forEach((level, li) => {
        const depth = topZ - level.z;
        // this level's own floor: its area without the deeper levels inside it
        const deeper = r.levels[li + 1];
        const floorRings = move(deeper ? difference(level.region, deeper.region) : level.region);
        // the holes opening at this level's floor or deeper: their column above cleared with it
        let area = union(
            level.region,
            r.holes.filter((h) => (openAt.get(h) ?? 0) >= depth - 0.005),
        );
        const tool = millFor(area) ?? mills[0];
        if (!tool) return;
        // an open step: let it out past the part's edge, so the tool runs off the side
        area = union(area, difference(offsetRegion(area, tool.diameter * 1.2), r.outline));
        // and never where the part stands higher than the level (whatever the outline missed):
        // that is an island the cutter keeps its radius off
        area = difference(area, level.blocked);
        if (!millFor(area)) notes.push("tooSmall");
        const rings = move(area);
        const start = above > 0 ? above : undefined;
        // (the first level starts at the faced top)
        roughing.push({
            ...base,
            name: `Уровень −${fmt(depth)}: черновая`,
            kind: "pocket",
            toolId: tool.id,
            ...fast(tool),
            ...adaptive,
            // short of the floor by its allowance, the walls by theirs
            depth: Math.max(0.05, depth - ALLOW),
            startDepth: start,
            rings,
        });
        finishing.push({
            ...base,
            name: `Уровень −${fmt(depth)}: чистовая`,
            kind: "pocket",
            toolId: tool.id,
            depth,
            startDepth: start,
            finishPasses: 1,
            floorAllowance: ALLOW,
            finishOnly: true,
            ...light(tool, 1.5),
            floorRings,
            ramp: false,
            rings,
        });
        // rest machining: where the cutter could not get (narrow places, corners between walls)
        // a smaller one goes — only there (a little over the edge of what the first one cleared)
        let done = area;
        let prev = tool;
        for (const small of mills.filter((t) => t.diameter < prev.diameter)) {
            const reached = offsetRegion(offsetRegion(done, -prev.diameter / 2), prev.diameter / 2);
            const rest = difference(done, reached).filter((q) => Math.abs(ringArea(q)) > 0.05);
            if (rest.length === 0) break;
            const restArea = intersect2(offsetRegion(rest, small.diameter / 2 + 0.2), area);
            if (offsetRegion(restArea, -small.diameter / 2 - 0.05).length === 0) {
                prev = small;
                continue;
            }
            // a narrow corner left (the usual case): the small cutter along the walls there only —
            // a pass a little off the wall, then on it, level by level down to the floor (its
            // roughing and finishing in one, no rings over what the larger cutter already took).
            // A wide part left (a slot the larger one could not enter): cleared as a pocket.
            const wide = offsetRegion(rest, -small.diameter * 0.75).length > 0;
            if (!wide) {
                const near = offsetRegion(rest, small.diameter / 2 + 0.3);
                const lines: Pt[][] = [];
                for (const off of [small.diameter / 2 + small.diameter * 0.45, small.diameter / 2])
                    for (const ring of offsetRegion(area, -off))
                        lines.push(...runsInside(densify(ring, 0.4), near));
                if (lines.length > 0)
                    roughing.push({
                        ...base,
                        name: `Уровень −${fmt(depth)}: углы фрезой ⌀${fmt(small.diameter)}`,
                        kind: "engrave",
                        // by the part's surface: never below where the cutter meets the part
                        onSurface: true,
                        toolId: small.id,
                        depth,
                        startDepth: start,
                        ramp: false,
                        allowance: 0,
                        rings: move(lines),
                    });
                prev = small;
                done = area;
                continue;
            }
            const restRings = move(restArea);
            roughing.push({
                ...base,
                name: `Уровень −${fmt(depth)}: доработка фрезой ⌀${fmt(small.diameter)}`,
                kind: "pocket",
                toolId: small.id,
                ...adaptive,
                depth: Math.max(0.05, depth - ALLOW),
                startDepth: start,
                rings: restRings,
            });
            finishing.push({
                ...base,
                name: `Уровень −${fmt(depth)}: чистовая доработка ⌀${fmt(small.diameter)}`,
                kind: "pocket",
                toolId: small.id,
                depth,
                startDepth: start,
                finishPasses: 1,
                floorAllowance: ALLOW,
                finishOnly: true,
                ...light(small, 1.5),
                floorRings,
                ramp: false,
                rings: restRings,
            });
            done = area;
            prev = small;
        }
        above = depth;
    });
    for (const h of windows) {
        const tool = millFor([h]);
        if (!tool) {
            notes.push("tooSmall");
            continue;
        }
        const c = circleOf(h);
        const name = c ? `Отверстие ⌀${fmt(c.d)}` : "Окно насквозь";
        // from the floor it opens at (the pocket above went down to it first)
        const at = openAt.get(h) ?? 0;
        // cleared whole, as a pocket through — a cut round only would leave a slug to fly out
        roughing.push({
            ...base,
            name: `${name}: черновая`,
            kind: "pocket",
            toolId: tool.id,
            ...fast(tool),
            ...adaptive,
            depth: thick + 0.3,
            startDepth: at > 0 ? at : undefined,
            rings: move([h]),
        });
        finishing.push({
            ...base,
            name: `${name}: чистовая`,
            kind: "pocket",
            toolId: tool.id,
            depth: thick + 0.3,
            startDepth: at > 0 ? at : undefined,
            finishPasses: 1,
            finishOnly: true,
            ...light(tool, 1.5),
            ramp: false,
            rings: move([h]),
        });
    }

    // 2. holes: spot, drill, bore
    const spotPoints = [...drillOps.values()].flat();
    if (spotter && spotPoints.length > 0) {
        const half = ((spotter.angle > 0 ? spotter.angle : 90) * Math.PI) / 360;
        const largest = Math.max(
            ...[...drillOps.keys()].map((id) => tools.find((t) => t.id === id)!.diameter),
        );
        holes.push({
            ...base,
            name: `Центровка × ${spotPoints.length}`,
            kind: "drill",
            toolId: spotter.id,
            // a cone as wide as the largest of the holes, at most 1.5 mm deep
            depth: Math.min(1.5, largest / 2 / Math.tan(half)),
            rings: [],
            points: spotPoints,
        });
    }
    for (const [toolId, points] of drillOps) {
        const d = tools.find((t) => t.id === toolId)!;
        holes.push({
            ...base,
            name: `Сверление ⌀${fmt(d.diameter)} × ${points.length}`,
            kind: "drill",
            toolId,
            depth: thick + 0.5,
            peck: d.diameter,
            rings: [],
            points,
        });
    }
    for (const e of helixOps.values()) {
        // roughed in a helix leaving the allowance; finished round in the finishing stage
        holes.push({
            ...base,
            name: `Отверстие ⌀${fmt(e.d)}${e.at > 0 ? ` с −${fmt(e.at)}` : ""} по спирали × ${e.points.length}: черновая`,
            kind: "helix",
            toolId: e.tool.id,
            depth: thick + 0.3,
            // from the floor the hole opens at: the level's pocket went down to it first
            startDepth: e.at > 0 ? e.at : undefined,
            holeDiameter: e.d,
            // a gentle helix: a quarter of the cutter's diameter per turn
            stepDown: Math.max(0.2, e.tool.diameter / 4),
            rings: [],
            points: e.points,
        });
        finishing.push({
            ...base,
            name: `Отверстие ⌀${fmt(e.d)}${e.at > 0 ? ` с −${fmt(e.at)}` : ""} × ${e.points.length}: чистовая`,
            kind: "helix",
            toolId: e.tool.id,
            depth: thick + 0.3,
            startDepth: e.at > 0 ? e.at : undefined,
            holeDiameter: e.d,
            finishPasses: 1,
            finishOnly: true,
            ...light(e.tool, 1.5),
            rings: [],
            points: e.points,
        });
    }

    // the broken edges, after the finishing: an angled cutter along each sharp edge, sunk so the
    // break is as wide as the model's (one pass; the cutter matching the slope best)
    const angled = tools.filter((t) => t.kind === "vbit" || t.kind === "chamfer");
    const edgeOps: Op[] = [];
    for (const e of r.edges) {
        const want = 2 * (90 - e.angle);
        const tool = [...angled].sort((a, b) => Math.abs(a.angle - want) - Math.abs(b.angle - want))[0];
        if (!tool) {
            notes.push("noChamferTool");
            break;
        }
        if (Math.abs(tool.angle - want) > 5) notes.push("chamferAngle");
        const half = ((tool.angle > 0 ? tool.angle : 90) * Math.PI) / 360;
        const depth = topZ - e.z + e.width / Math.tan(half);
        edgeOps.push({
            ...base,
            name: `Кромка ${fmt(e.width)} × ${e.angle}° на −${fmt(topZ - e.z)}`,
            kind: "engrave",
            toolId: tool.id,
            depth,
            stepDown: depth,
            startDepth: topZ - e.z,
            onSurface: true,
            ramp: false,
            allowance: 0,
            rings: move(e.lines),
        });
    }

    // 4. cut free last: rough and finish its own wall, tabs holding the part
    const cutter = mills.find((t) => t.diameter <= 6) ?? mills[0];
    const cut: Op[] = !cutter
        ? []
        : setup === "A"
          ? []
          : [
                {
                    ...base,
                    name: "Вырезать по контуру",
                    kind: "profile",
                    side: "outside",
                    toolId: cutter.id,
                    depth: thick + 0.3,
                    finishPasses: 1,
                    tabs: { count: 4, width: 6, height: Math.min(1.5, (thick - face) / 3) },
                    rings: move(r.outline),
                },
            ];
    if (cutter && setup === "A")
        // side A: the outline's wall as deep as this side goes, a 1 mm skin left to hold the part
        // (side B cuts through it)
        finishing.push({
            ...base,
            name: "Контур детали (без отделения)",
            kind: "profile",
            side: "outside",
            toolId: cutter.id,
            depth: Math.max(0.5, thick - 1),
            startDepth: face > 0 ? face : undefined,
            finishPasses: 1,
            rings: move(r.outline),
        });
    const w = r.max[0] - r.min[0] + 2 * margin;
    const hgt = r.max[1] - r.min[1] + 2 * margin;
    return {
        shift,
        stock: { minX: 0, minY: 0, width: w, height: hgt, top: 0, bottom: -thick },
        // the tool changed as seldom as can be: the largest cutter does all it can (its roughing —
        // levels in their order, each from the one above — its holes, then its finishing), then
        // the next smaller and on; drills after the cutters; the angled cutters on the edges; the
        // part cut free last
        operations: [
            ...byTool([...roughing, ...holes.filter((o) => o.kind !== "drill"), ...finishing], tools),
            ...holes.filter((o) => o.kind === "drill"),
            ...byTool(edgeOps),
            ...cut,
        ],
        notes: [...new Set(notes)],
    };
}

/**
 * One tool's operations together, the order within kept; given the tools, the larger cutters
 * first (finishing: the big cutter takes what it reaches, the smaller one only what is left).
 */
function byTool<T extends { toolId: string }>(ops: T[], tools?: readonly CamTool[]): T[] {
    const order: string[] = [];
    for (const o of ops) if (!order.includes(o.toolId)) order.push(o.toolId);
    if (tools) {
        const d = (id: string) => tools.find((t) => t.id === id)?.diameter ?? 0;
        order.sort((a, b) => d(b) - d(a));
    }
    return order.flatMap((id) => ops.filter((o) => o.toolId === id));
}

const fmt = (v: number) => String(Math.round(v * 100) / 100).replace(".", ",");

/**
 * The highest point of the part over each cell (every triangle not seen edge-on rasterised, the
 * highest wins), sampled at a point.
 */
function topMap(
    p: ArrayLike<number>,
    idx: ArrayLike<number>,
    min: [number, number, number],
    max: [number, number, number],
): { at(x: number, y: number): number; above(h: number): Pt[][] } {
    const w = max[0] - min[0];
    const h = max[1] - min[1];
    const cell = Math.max(0.2, Math.sqrt((w * h) / 400_000));
    const cols = Math.ceil(w / cell) + 2;
    const rows = Math.ceil(h / cell) + 2;
    const z = new Float32Array(cols * rows).fill(-Infinity);
    for (let t = 0; t + 2 < idx.length; t += 3) {
        const a = idx[t] * 3;
        const b = idx[t + 1] * 3;
        const c = idx[t + 2] * 3;
        const ax = p[a],
            ay = p[a + 1],
            bx = p[b],
            by = p[b + 1],
            cx = p[c],
            cy = p[c + 1];
        const det = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
        if (Math.abs(det) < 1e-12) continue;
        // an upright wall (nearly edge-on from above) is no cover: its thin shadow would put the
        // wall's top over the floor beside it
        const ux = bx - ax,
            uy = by - ay,
            uz = p[b + 2] - p[a + 2];
        const vx = cx - ax,
            vy = cy - ay,
            vz = p[c + 2] - p[a + 2];
        const nl3 = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
        if (nl3 > 0 && Math.abs(ux * vy - uy * vx) / nl3 < 0.05) continue;
        const c0 = Math.max(0, Math.ceil((Math.min(ax, bx, cx) - min[0]) / cell));
        const c1 = Math.min(cols - 1, Math.floor((Math.max(ax, bx, cx) - min[0]) / cell));
        const r0 = Math.max(0, Math.ceil((Math.min(ay, by, cy) - min[1]) / cell));
        const r1 = Math.min(rows - 1, Math.floor((Math.max(ay, by, cy) - min[1]) / cell));
        for (let r = r0; r <= r1; r++) {
            const y = min[1] + r * cell;
            for (let col = c0; col <= c1; col++) {
                const x = min[0] + col * cell;
                const l1 = ((by - cy) * (x - cx) + (cx - bx) * (y - cy)) / det;
                const l2 = ((cy - ay) * (x - cx) + (ax - cx) * (y - cy)) / det;
                const l3 = 1 - l1 - l2;
                if (l1 < -1e-9 || l2 < -1e-9 || l3 < -1e-9) continue;
                const zz = l1 * p[a + 2] + l2 * p[b + 2] + l3 * p[c + 2];
                const k = r * cols + col;
                if (zz > z[k]) z[k] = zz;
            }
        }
    }
    return {
        /** The cells higher than `h`, as a region (a little over their outline). */
        above(h: number): Pt[][] {
            const rects: Pt[][] = [];
            for (let r = 0; r < rows; r++) {
                let c = 0;
                while (c < cols) {
                    if (!(z[r * cols + c] > h)) {
                        c++;
                        continue;
                    }
                    const c0 = c;
                    while (c < cols && z[r * cols + c] > h) c++;
                    const x0 = min[0] + (c0 - 0.5) * cell;
                    const x1 = min[0] + (c - 0.5) * cell;
                    const y0 = min[1] + (r - 0.5) * cell;
                    const y1 = y0 + cell;
                    rects.push([
                        { x: x0, y: y0 },
                        { x: x1, y: y0 },
                        { x: x1, y: y1 },
                        { x: x0, y: y1 },
                    ]);
                }
            }
            return rects.length > 0 ? offsetRegion(union(rects), cell * 0.5) : [];
        },
        at(x: number, y: number) {
            // the highest of the cells round the point (a face's own edge stays itself)
            const fc = (x - min[0]) / cell;
            const fr = (y - min[1]) / cell;
            const c0 = Math.max(0, Math.min(cols - 1, Math.round(fc)));
            const r0 = Math.max(0, Math.min(rows - 1, Math.round(fr)));
            return z[r0 * cols + c0];
        },
    };
}

/** A ring with no piece longer than `step` (more points on its long edges). */
function densify(ring: readonly Pt[], step: number): Pt[] {
    const out: Pt[] = [];
    for (let i = 0; i < ring.length; i++) {
        const a = ring[i];
        const b = ring[(i + 1) % ring.length];
        const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / step));
        for (let k = 0; k < n; k++)
            out.push({ x: a.x + ((b.x - a.x) * k) / n, y: a.y + ((b.y - a.y) * k) / n });
    }
    return out;
}

/** The stretches of a closed ring inside a region: open lines (the whole ring closed if all of it). */
function runsInside(ring: readonly Pt[], within: readonly Pt[][]): Pt[][] {
    const inside = ring.map((q) => {
        let k = false;
        for (const r of within) if (inRingPt(q, r)) k = !k;
        return k;
    });
    if (inside.every((x) => x)) return [[...ring, ring[0]]];
    const start = inside.findIndex((x) => !x);
    if (start < 0) return [];
    const out: Pt[][] = [];
    let run: Pt[] = [];
    for (let i = 1; i <= ring.length; i++) {
        const k = (start + i) % ring.length;
        if (inside[k]) run.push(ring[k]);
        else {
            if (run.length >= 2) out.push(run);
            run = [];
        }
    }
    if (run.length >= 2) out.push(run);
    return out;
}
