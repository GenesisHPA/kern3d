// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { CamTool } from "./camTools";
import type { Pt } from "./offset";
import type { MillMove } from "./toolpath";

/**
 * The stock as the program has left it so far: a grid of heights over the stock's box (the top at
 * first; outside the box there is no material), every cutting move lowering what its tool's shape
 * sweeps. It is what the program knows for sure about the material — not what an operation
 * assumes (a level «already cleared», the stock a roughing «should have» left) — so a rapid can be
 * checked against it before it is made: a rapid through material is a crash.
 *
 * A cell holds the height at its centre. Cutting lowers a cell only where the tool's own shape
 * reaches its centre (never more than the tool took), so the map is never lower than the real
 * stock at the cells' centres.
 */
export interface StockBox {
    minX: number;
    minY: number;
    width: number;
    height: number;
    top: number;
    bottom: number;
}

/** The cutter's bottom above its tip at distance d from its axis (flat 0, ball its curve, V its cone). */
export function toolRise(tool: CamTool, d: number): number {
    const r = tool.diameter / 2;
    if (tool.kind === "ball") return r - Math.sqrt(Math.max(0, r * r - d * d));
    if (tool.kind === "bull") {
        const c = Math.min(r, tool.cornerRadius);
        if (d <= r - c) return 0;
        const u = d - (r - c);
        return c - Math.sqrt(Math.max(0, c * c - u * u));
    }
    if (tool.kind === "vbit" || tool.kind === "chamfer" || tool.kind === "drill") {
        const half = ((tool.angle > 0 ? tool.angle : 90) * Math.PI) / 360;
        return d / Math.tan(half);
    }
    return 0;
}

interface P3 {
    x: number;
    y: number;
    z: number;
}

export class StockMap {
    readonly cell: number;
    readonly cols: number;
    readonly rows: number;
    readonly z: Float32Array;

    constructor(
        readonly box: StockBox,
        /** Cell size, mm (capped to about two million cells). */
        cell = 0.25,
    ) {
        this.cell = Math.max(cell, Math.sqrt((box.width * box.height) / 2_000_000));
        this.cols = Math.max(2, Math.ceil(box.width / this.cell) + 1);
        this.rows = Math.max(2, Math.ceil(box.height / this.cell) + 1);
        this.z = new Float32Array(this.cols * this.rows).fill(box.top);
    }

    /** A copy to cut into on its own (an operation following its own cuts as it plans them). */
    copy(): StockMap {
        const c = new StockMap(this.box, this.cell);
        c.z.set(this.z);
        return c;
    }

    /** The cutting moves of a list from index `start` on (the tool coming from the one before). */
    cutMoves(moves: readonly MillMove[], start: number, tool: CamTool) {
        for (let i = Math.max(1, start); i < moves.length; i++)
            if (moves[i].type !== "rapid") this.cut(moves[i - 1], moves[i], tool);
    }

    /** The stock's height at (x, y); −∞ off the stock (no material there). */
    heightAt(x: number, y: number): number {
        const c = Math.round((x - this.box.minX) / this.cell);
        const r = Math.round((y - this.box.minY) / this.cell);
        if (c < 0 || r < 0 || c >= this.cols || r >= this.rows) return -Infinity;
        return this.z[r * this.cols + c];
    }

    /**
     * Every cell whose centre lies within `radius` of the segment a → b (in plan), with the part
     * [t0, t1] of the segment over it and the distance at its closest.
     */
    private visit(
        a: P3,
        b: P3,
        radius: number,
        each: (k: number, t0: number, t1: number, tc: number, dmin: number) => void,
    ) {
        if (radius <= 0) return;
        const { cell, cols, rows } = this;
        const ox = this.box.minX;
        const oy = this.box.minY;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const l2 = dx * dx + dy * dy;
        const len = Math.sqrt(l2);
        const r0 = Math.max(0, Math.ceil((Math.min(a.y, b.y) - radius - oy) / cell));
        const r1 = Math.min(rows - 1, Math.floor((Math.max(a.y, b.y) + radius - oy) / cell));
        const R2 = radius * radius;
        for (let row = r0; row <= r1; row++) {
            const y = oy + row * cell;
            // the capsule's span along this row: the two end disks and the band between them
            let lo = Infinity;
            let hi = -Infinity;
            for (const p of [a, b]) {
                const h = R2 - (y - p.y) * (y - p.y);
                if (h >= 0) {
                    const w = Math.sqrt(h);
                    lo = Math.min(lo, p.x - w);
                    hi = Math.max(hi, p.x + w);
                }
            }
            if (len > 1e-9 && Math.abs(dy) > 1e-12) {
                // the band: |cross| ≤ R·len and the projection within [0, 1]
                const nx = -dy / len;
                const ny = dx / len;
                const corners = [
                    { x: a.x + nx * radius, y: a.y + ny * radius },
                    { x: b.x + nx * radius, y: b.y + ny * radius },
                    { x: b.x - nx * radius, y: b.y - ny * radius },
                    { x: a.x - nx * radius, y: a.y - ny * radius },
                ];
                for (let i = 0; i < 4; i++) {
                    const p = corners[i];
                    const q = corners[(i + 1) % 4];
                    if (p.y > y === q.y > y || p.y === q.y) continue;
                    const x = p.x + ((y - p.y) * (q.x - p.x)) / (q.y - p.y);
                    lo = Math.min(lo, x);
                    hi = Math.max(hi, x);
                }
            } else if (len > 1e-9 && Math.abs(y - a.y) <= radius) {
                lo = Math.min(lo, Math.min(a.x, b.x));
                hi = Math.max(hi, Math.max(a.x, b.x));
            }
            if (hi < lo) continue;
            const c0 = Math.max(0, Math.ceil((lo - ox) / cell - 1e-9));
            const c1 = Math.min(cols - 1, Math.floor((hi - ox) / cell + 1e-9));
            for (let col = c0; col <= c1; col++) {
                const x = ox + col * cell;
                let t0 = 0;
                let t1 = 1;
                let tc = 0;
                let d2: number;
                if (len <= 1e-9) d2 = (x - a.x) * (x - a.x) + (y - a.y) * (y - a.y);
                else {
                    const tl = ((x - a.x) * dx + (y - a.y) * dy) / l2;
                    const cross = ((x - a.x) * dy - (y - a.y) * dx) / len;
                    tc = Math.max(0, Math.min(1, tl));
                    const px = a.x + dx * tc - x;
                    const py = a.y + dy * tc - y;
                    d2 = px * px + py * py;
                    if (d2 > R2) continue;
                    const half = Math.sqrt(Math.max(0, R2 - cross * cross)) / len;
                    t0 = Math.max(0, tl - half);
                    t1 = Math.min(1, tl + half);
                }
                if (d2 > R2) continue;
                each(row * cols + col, t0, t1, tc, Math.sqrt(d2));
            }
        }
    }

    /** A cutting move a → b with `tool`: the stock under its shape lowered. */
    cut(a: P3, b: P3, tool: CamTool) {
        const r = tool.diameter / 2;
        if (r <= 0 || Math.min(a.z, b.z) >= this.box.top) return;
        const flat = tool.kind === "flat";
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const len = Math.hypot(dx, dy);
        const zAt = (t: number) => a.z + (b.z - a.z) * t;
        this.visit(a, b, r, (k, t0, t1, tc, dmin) => {
            let low: number;
            if (flat) low = Math.min(zAt(t0), zAt(t1));
            else if (a.z === b.z || len <= 1e-9) low = Math.min(a.z, b.z) + toolRise(tool, dmin);
            else {
                // shaped and sloping: the lowest of a few places along (never lower than it cut)
                low = Infinity;
                const k0 = this.z[k];
                const cx = this.box.minX + (k % this.cols) * this.cell;
                const cy = this.box.minY + Math.floor(k / this.cols) * this.cell;
                for (const t of [t0, t1, tc, (t0 + tc) / 2, (tc + t1) / 2]) {
                    const d = Math.hypot(a.x + dx * t - cx, a.y + dy * t - cy);
                    if (d > r) continue;
                    low = Math.min(low, zAt(t) + toolRise(tool, d));
                }
                if (low >= k0) return;
            }
            const v = Math.max(this.box.bottom, low);
            if (v < this.z[k]) this.z[k] = v;
        });
    }

    /**
     * How deep a move a → b (the tool's tip) would go into the stock under the tool's shape
     * within `radius` of its axis: the most any material stands above the tool's bottom on the
     * way (≤ 0: clear).
     */
    intrusion(a: P3, b: P3, tool: CamTool, radius: number): number {
        let worst = -Infinity;
        const zAt = (t: number) => a.z + (b.z - a.z) * t;
        this.visit(a, b, radius, (k, t0, t1, _tc, dmin) => {
            // the tool's bottom over this cell: never lower than its lowest tip there plus the
            // shape's rise at its nearest (a bound from below — the check errs on the safe side)
            const bottom = Math.min(zAt(t0), zAt(t1)) + toolRise(tool, dmin);
            const v = this.z[k] - bottom;
            if (v > worst) worst = v;
        });
        return worst;
    }

    /**
     * The lowest the tool's tip may cross from a to b (in plan) without touching the stock within
     * `radius` of its axis: the highest material less the shape's rise there; −∞ if none.
     */
    clearTip(a: Pt, b: Pt, tool: CamTool, radius: number): number {
        let high = -Infinity;
        this.visit({ ...a, z: 0 }, { ...b, z: 0 }, radius, (k, _t0, _t1, _tc, dmin) => {
            const v = this.z[k] - toolRise(tool, dmin);
            if (v > high) high = v;
        });
        return high;
    }

    /** The highest stock over a region (closed rings, even-odd; their cells' centres inside). */
    highestIn(rings: readonly Pt[][]): number {
        const { cell, cols, rows } = this;
        let high = -Infinity;
        let y0 = Infinity;
        let y1 = -Infinity;
        for (const ring of rings)
            for (const q of ring) {
                y0 = Math.min(y0, q.y);
                y1 = Math.max(y1, q.y);
            }
        if (!Number.isFinite(y0)) return high;
        const r0 = Math.max(0, Math.ceil((y0 - this.box.minY) / cell));
        const r1 = Math.min(rows - 1, Math.floor((y1 - this.box.minY) / cell));
        for (let r = r0; r <= r1; r++) {
            const y = this.box.minY + r * cell;
            const xs: number[] = [];
            for (const ring of rings)
                for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
                    const a = ring[i];
                    const b = ring[j];
                    if (a.y > y !== b.y > y) xs.push(a.x + ((y - a.y) * (b.x - a.x)) / (b.y - a.y));
                }
            xs.sort((p, q) => p - q);
            for (let k = 0; k + 1 < xs.length; k += 2) {
                const c0 = Math.max(0, Math.ceil((xs[k] - this.box.minX) / cell));
                const c1 = Math.min(cols - 1, Math.floor((xs[k + 1] - this.box.minX) / cell));
                for (let c = c0; c <= c1; c++) {
                    const v = this.z[r * cols + c];
                    if (v > high) high = v;
                }
            }
        }
        return high;
    }

    /** The highest stock within `radius` of any point on the polyline (in plan); −∞ if none. */
    highestAlong(line: readonly Pt[], radius: number, closed = false): number {
        let high = -Infinity;
        const n = line.length < 2 ? 0 : closed ? line.length : line.length - 1;
        const z0 = { z: 0 };
        if (line.length === 1)
            this.visit({ ...line[0], ...z0 }, { ...line[0], ...z0 }, radius, (k) => {
                if (this.z[k] > high) high = this.z[k];
            });
        for (let i = 0; i < n; i++) {
            const p = line[i];
            const q = line[(i + 1) % line.length];
            this.visit({ ...p, ...z0 }, { ...q, ...z0 }, radius, (k) => {
                if (this.z[k] > high) high = this.z[k];
            });
        }
        return high;
    }
}

/**
 * The rapids of one operation made safe against the stock the program has left before them
 * (and the operation's own cuts so far), the cuts stamped into the map as they come. A rapid
 * whose tool would meet material is replaced: up first to just over everything on its way (the
 * clearance over it), across, and down at rapid only to just over the stock at its end — the rest
 * at the plunge feed. A rapid straight up never meets anything.
 *
 * `radius`: how near the axis material counts (the tool's radius less a hair: a wall's finishing
 * allowance brushed by the cutter's edge on the way down is no crash).
 */
export function guardRapids(
    moves: readonly MillMove[],
    from: P3,
    tool: CamTool,
    map: StockMap,
    clearance: number,
): { moves: MillMove[]; fixed: number } {
    const r = tool.diameter / 2;
    const radius = Math.max(r * 0.5, r - 0.3);
    const out: MillMove[] = [];
    let pos: P3 = { ...from };
    let fixed = 0;
    const push = (m: MillMove) => {
        const l = out.at(-1) ?? pos;
        if (Math.abs(l.x - m.x) < 1e-9 && Math.abs(l.y - m.y) < 1e-9 && Math.abs(l.z - m.z) < 1e-9) return;
        out.push(m);
    };
    for (const m of moves) {
        if (m.type !== "rapid") {
            map.cut(pos, m, tool);
            push(m);
            pos = m;
            continue;
        }
        const vertical = Math.abs(m.x - pos.x) < 1e-9 && Math.abs(m.y - pos.y) < 1e-9;
        if ((vertical && m.z >= pos.z - 1e-9) || map.intrusion(pos, m, tool, radius) <= 0.02) {
            push(m);
            pos = m;
            continue;
        }
        fixed++;
        // over everything on the way (as high as the move itself at least)
        let z = Math.max(pos.z, m.z);
        if (!vertical) {
            z = Math.max(z, map.clearTip(pos, m, tool, radius) + clearance);
            if (z > pos.z + 1e-9) push({ type: "rapid", x: pos.x, y: pos.y, z });
            push({ type: "rapid", x: m.x, y: m.y, z });
        }
        // down: at rapid to just over the stock under the tool there, the rest at the plunge feed
        const over = map.clearTip(m, m, tool, radius) + clearance;
        const fast = Math.max(m.z, over);
        if (fast < z - 1e-9) push({ type: "rapid", x: m.x, y: m.y, z: fast });
        const at = out.at(-1) ?? pos;
        if (m.z < at.z - 1e-9) {
            const plunge: MillMove = { type: "plunge", x: m.x, y: m.y, z: m.z };
            map.cut(at, plunge, tool);
            push(plunge);
        }
        pos = m;
    }
    return { moves: out, fixed };
}
