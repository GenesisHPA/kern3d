// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { type CamTool, isKnife } from "./camTools";
import type { Pt } from "./offset";
import { type HeightField, heightField } from "./surface3d";
import {
    type CamOperation,
    cutData,
    type Heights,
    levels,
    type MillMove,
    ROTARY_OPERATION_KINDS,
} from "./toolpath";

/**
 * The 4th (rotary) axis A: a chuck on the table turning the work about a line along X or Y.
 *
 * Coordinates: in a job with the rotary axis on, the work zero is ON THE AXIS — Z0 at its centre
 * line, and Y0 (axis along X) or X0 (axis along Y) on it; X (or Y) along it as the stock is drawn.
 * A is in degrees, positive by the right hand about the axis' + direction (the setting
 * `reverse` turns the written sign over for a chuck wired the other way). The part as it sits
 * at A = 0 is the "part frame"; at A = θ the machine sees it turned by θ: `machine = R(θ)·part`.
 *
 * Two separate modes:
 * - indexed (3+1): any 3-axis operation run once per angle in `indexAngles` — the part turned to
 *   the angle, cut from above as usual (its top, Z 0 of the operation, at the stock's radius), A
 *   still while cutting, up to the safe radius and `G0 A…` between the sides;
 * - continuous (wrap): `wrap4` — outlines drawn in the unrolled cylinder (along the axis ×
 *   round the circumference, mm) cut into it at a depth with A turning as the cutter moves;
 *   `helix4` — a helical groove / thread on a shaft: X (or Y) and A together at the lead.
 */
export type RotaryAxis = "x" | "y";

export interface RotarySettings {
    /** The job is cut on the rotary axis (Z0 on the axis, A in the program). */
    enabled: boolean;
    /** Which table axis the chuck's axis lies along. */
    axis: RotaryAxis;
    /** The stock's diameter in the chuck, mm (the safe radius is half of it plus the safe height). */
    diameter: number;
    /** A written with the opposite sign (a chuck turning the other way for +A). */
    reverse?: boolean;
    /**
     * Feed of moves that turn A: "g93" — inverse time (F = 1 / minutes for the move: exact
     * whatever the radius; FluidNC, grbl, LinuxCNC, Mach3 have it); "g94" — units per minute with
     * F worked out so the cutter's real speed on the work is the feed (the controller counts a
     * degree as a millimetre).
     */
    feedMode?: "g93" | "g94";
}

export function defaultRotary(): RotarySettings {
    return { enabled: false, axis: "x", diameter: 40, feedMode: "g93" };
}

export function parseRotary(raw: any): RotarySettings | undefined {
    if (raw === null || typeof raw !== "object") return undefined;
    const d = Number(raw.diameter);
    return {
        enabled: raw.enabled === true,
        axis: raw.axis === "y" ? "y" : "x",
        diameter: Number.isFinite(d) && d > 0 ? d : 40,
        reverse: raw.reverse === true ? true : undefined,
        feedMode: raw.feedMode === "g94" ? "g94" : "g93",
    };
}

export const ROTARY_KINDS = ROTARY_OPERATION_KINDS;
export type RotaryKind = (typeof ROTARY_KINDS)[number];

export function isRotaryKind(kind: string): kind is RotaryKind {
    return (ROTARY_KINDS as readonly string[]).includes(kind);
}

/** The rotary job's settings when it is on (a knife job never turns). */
export function activeRotary(r: RotarySettings | undefined): RotarySettings | undefined {
    return r?.enabled === true && r.diameter > 0 ? r : undefined;
}

/** The sides an operation is cut at in a rotary job: its angles, else A 0 alone. */
export function indexAngles(op: CamOperation): number[] {
    const a = (op.indexAngles ?? []).filter((v) => Number.isFinite(v));
    return a.length > 0 ? a : [0];
}

/** «0, 90, 180, 270» (or with ; / spaces) → the angles, in degrees. */
export function parseAngles(text: string): number[] {
    return text
        .split(/[\s,;]+/)
        .map((s) => Number(s.replace(",", ".")))
        .filter((v) => Number.isFinite(v));
}

/** The angle equal to `a` modulo 360 nearest `from` (the short way round, a half turn forward). */
export function nearestTurn(a: number, from: number): number {
    let d = (a - from) % 360;
    if (d > 180) d -= 360;
    if (d <= -180) d += 360;
    return from + d;
}

// ---- turning points about the axis --------------------------------------------------------

/** A point turned by `deg` about the axis (right hand), the axis through the origin. */
export function turn(
    p: { x: number; y: number; z: number },
    axis: RotaryAxis,
    deg: number,
): { x: number; y: number; z: number } {
    const r = (deg * Math.PI) / 180;
    const c = Math.cos(r);
    const s = Math.sin(r);
    if (axis === "x") return { x: p.x, y: p.y * c - p.z * s, z: p.y * s + p.z * c };
    return { x: p.x * c + p.z * s, y: p.y, z: -p.x * s + p.z * c };
}

/** The distance of a point from the axis. */
export function radiusOf(p: { x: number; y: number; z: number }, axis: RotaryAxis): number {
    return axis === "x" ? Math.hypot(p.y, p.z) : Math.hypot(p.x, p.z);
}

/**
 * Machine moves (with A) as lines in the part frame — where the cutter goes ON THE PART, for
 * the preview: a move that turns A is split every `stepDeg` so a helix shows as one.
 */
export function toPartFrame(moves: readonly MillMove[], axis: RotaryAxis, stepDeg = 5): MillMove[] {
    const out: MillMove[] = [];
    let prev: MillMove | undefined;
    for (const m of moves) {
        const a1 = m.a ?? 0;
        const a0 = prev ? (prev.a ?? 0) : a1;
        const n = prev ? Math.max(1, Math.ceil(Math.abs(a1 - a0) / stepDeg)) : 1;
        for (let i = 1; i <= n; i++) {
            const k = i / n;
            const p = prev
                ? {
                      x: prev.x + (m.x - prev.x) * k,
                      y: prev.y + (m.y - prev.y) * k,
                      z: prev.z + (m.z - prev.z) * k,
                  }
                : m;
            const q = turn(p, axis, -(a0 + (a1 - a0) * k));
            out.push({ type: m.type, x: q.x, y: q.y, z: q.z, feedScale: m.feedScale });
        }
        prev = m;
    }
    return out;
}

// ---- indexed (3+1) ------------------------------------------------------------------------

/** The stock seen from above at any angle: along the axis as drawn, ±radius across it. */
export function sideStock(
    stock: { minX: number; minY: number; width: number; height: number },
    r: RotarySettings,
) {
    const R = r.diameter / 2;
    return r.axis === "x"
        ? { minX: stock.minX, width: stock.width, minY: -R, height: 2 * R, top: 0, bottom: -2 * R }
        : { minX: -R, width: 2 * R, minY: stock.minY, height: stock.height, top: 0, bottom: -2 * R };
}

/**
 * The part's surface for a side: the mesh (part frame, the axis through the origin) turned to
 * the angle, its Z lowered by the stock's radius so the stock's top is Z 0 as 3-axis
 * operations expect.
 */
export function sideSurface(
    mesh: { position: ArrayLike<number>; index: ArrayLike<number> },
    stock: { minX: number; minY: number; width: number; height: number },
    r: RotarySettings,
    deg: number,
): HeightField {
    const R = r.diameter / 2;
    const p = mesh.position;
    const position = new Float32Array(p.length);
    for (let i = 0; i + 2 < p.length; i += 3) {
        const q = turn({ x: p[i], y: p[i + 1], z: p[i + 2] }, r.axis, deg);
        position[i] = q.x;
        position[i + 1] = q.y;
        position[i + 2] = q.z - R;
    }
    return heightField({ position, index: mesh.index }, sideStock(stock, r));
}

/**
 * One side's 3-axis moves (top Z 0) as rotary moves: raised by the stock's radius (Z0 on the
 * axis) at A = `deg`, ending at the safe radius.
 */
export function sideMoves(list: readonly MillMove[], r: RotarySettings, h: Heights, deg: number): MillMove[] {
    const R = r.diameter / 2;
    const out = list.map((m) => ({ ...m, z: m.z + R, a: deg }));
    const end = out.at(-1);
    if (end && end.z < R + h.safeZ - 1e-9)
        out.push({ type: "rapid", x: end.x, y: end.y, z: R + h.safeZ, a: deg });
    return out;
}

// ---- continuous: wrapping, helical grooves -------------------------------------------------

/** A point over the axis at `along` (X for an axis along X, else Y), `z` from the axis, A `a`. */
function over(r: RotarySettings, along: number, z: number, a: number, type: MillMove["type"]): MillMove {
    return r.axis === "x" ? { type, x: along, y: 0, z, a } : { type, x: 0, y: along, z, a };
}

/** The surface diameter an operation works on: its own, else the stock's. */
function surfaceDiameter(op: CamOperation, r: RotarySettings): number {
    return op.wrapDiameter !== undefined && op.wrapDiameter > 0 ? op.wrapDiameter : r.diameter;
}

/**
 * Wrapping: the outlines read as drawn on the cylinder unrolled — along the axis (X for an
 * axis along X, else Y) and round it (the other coordinate, mm on the surface diameter: one
 * turn is π·D) — cut that deep, level by level (the cutter over the axis, A turning). A line
 * straight on the unrolled surface is a single move: X and A together at one radius are exactly
 * that line on the cylinder.
 */
export function wrapMoves(op: CamOperation, tool: CamTool, h: Heights, r: RotarySettings): MillMove[] {
    if (isKnife(tool)) return [];
    const D = surfaceDiameter(op, r);
    const R = D / 2;
    const safe = Math.max(R, r.diameter / 2) + h.safeZ;
    const c = cutData(op, tool);
    const zs = levels(Math.min(op.depth, R), c.stepDown).map((z) => R + z);
    if (zs.length === 0) return [];
    const toA = (round: number) => (round / (Math.PI * D)) * 360;
    const unroll = (p: Pt) => (r.axis === "x" ? { u: p.x, a: toA(p.y) } : { u: p.y, a: toA(p.x) });
    const out: MillMove[] = [];
    for (const ring of op.rings) {
        if (ring.length < 2) continue;
        const pts = ring.map(unroll);
        const closed = ring.length > 2;
        if (closed) pts.push(pts[0]);
        const s = pts[0];
        out.push(over(r, s.u, safe, s.a, "rapid"), over(r, s.u, R + h.clearance, s.a, "rapid"));
        zs.forEach((z, i) => {
            const path = closed || i % 2 === 0 ? pts : [...pts].reverse();
            out.push(over(r, path[0].u, z, path[0].a, "plunge"));
            for (const p of path.slice(1)) out.push(over(r, p.u, z, p.a, "feed"));
        });
        const e = out.at(-1)!;
        out.push(over(r, r.axis === "x" ? e.x : e.y, safe, e.a ?? 0, "rapid"));
    }
    return out;
}

/** The depths of a thread's passes: equal chip area (shallower each time), `n` of them. */
export function threadDepths(depth: number, n: number): number[] {
    const k = Math.max(1, Math.round(n));
    return Array.from({ length: k }, (_, i) => depth * Math.sqrt((i + 1) / k));
}

/**
 * A helical groove or a thread on a shaft: from `rotaryStart` to `rotaryEnd` along the axis at
 * `pitch` mm per turn of each start (`starts` of them, evenly round), right hand unless
 * `leftHand`. Every pass: in radially at the start to its depth, along the helix (X / Y and A
 * together), out radially, up to the safe radius and back. The passes go deeper by equal chip
 * area (`passes`, else as many as the step down needs); all the starts at one depth before the
 * next; a spring pass repeats the last.
 *
 * Hand: a right-hand thread turns anticlockwise seen from its end as it comes towards you — in
 * the machine, A goes DOWN as the cutter goes up the axis (the part turned by +A carries a point
 * under the cutter the other way round).
 */
export function helixMoves4(op: CamOperation, tool: CamTool, h: Heights, r: RotarySettings): MillMove[] {
    if (isKnife(tool)) return [];
    const D = surfaceDiameter(op, r);
    const R = D / 2;
    const safe = Math.max(R, r.diameter / 2) + h.safeZ;
    const pitch = op.pitch ?? 0;
    const u0 = op.rotaryStart ?? 0;
    const u1 = op.rotaryEnd ?? u0;
    const depth = Math.min(op.depth, R);
    if (!(pitch > 0) || Math.abs(u1 - u0) < 1e-6 || depth <= 0) return [];
    const c = cutData(op, tool);
    const passes =
        op.passes !== undefined && op.passes > 0 ? op.passes : Math.ceil(depth / c.stepDown - 1e-9);
    const depths = threadDepths(depth, passes);
    if (op.springPass) depths.push(depth);
    const starts = Math.max(1, Math.round(op.starts ?? 1));
    const turnA = ((op.leftHand ? 1 : -1) * 360 * (u1 - u0)) / pitch;
    const out: MillMove[] = [];
    for (const d of depths)
        for (let k = 0; k < starts; k++) {
            const a0 = (360 * k) / starts;
            const z = R - d;
            out.push(
                over(r, u0, safe, a0, "rapid"),
                over(r, u0, R + h.clearance, a0, "rapid"),
                over(r, u0, z, a0, "plunge"),
                over(r, u1, z, a0 + turnA, "feed"),
                over(r, u1, R + h.clearance, a0 + turnA, "feed"),
                over(r, u1, safe, a0 + turnA, "rapid"),
            );
        }
    return out;
}

/** A continuous rotary operation's moves (nothing for a 3-axis kind). */
export function rotaryOpMoves(op: CamOperation, tool: CamTool, h: Heights, r: RotarySettings): MillMove[] {
    if (op.kind === "wrap4") return wrapMoves(op, tool, h, r);
    if (op.kind === "helix4") return helixMoves4(op, tool, h, r);
    return [];
}

// ---- the part onto the axis ----------------------------------------------------------------

/**
 * Where to move a body so it turns about the axis: its box centred on the axis across it and in
 * Z, its start along the axis at `alongStart`. Also how far it reaches from the axis (the
 * smallest stock that holds it) and its length.
 */
export function axisPlacement(
    position: ArrayLike<number>,
    axis: RotaryAxis,
    alongStart: number,
): { shift: [number, number, number]; radius: number; length: number } {
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i + 2 < position.length; i += 3)
        for (let k = 0; k < 3; k++) {
            min[k] = Math.min(min[k], position[i + k]);
            max[k] = Math.max(max[k], position[i + k]);
        }
    const along = axis === "x" ? 0 : 1;
    const across = axis === "x" ? 1 : 0;
    const shift: [number, number, number] = [0, 0, 0];
    shift[along] = alongStart - min[along];
    shift[across] = -(min[across] + max[across]) / 2;
    shift[2] = -(min[2] + max[2]) / 2;
    let radius = 0;
    for (let i = 0; i + 2 < position.length; i += 3)
        radius = Math.max(
            radius,
            Math.hypot(position[i + across] + shift[across], position[i + 2] + shift[2]),
        );
    return { shift, radius, length: max[along] - min[along] };
}
