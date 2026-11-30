// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

/**
 * Arc fitting for the G-code: a run of short straight moves that lies on a circle (within
 * `tol`) is written as one G2/G3 — a helix too, its Z changing evenly with the angle. The path
 * stays within the tolerance; the program gets much shorter (rings, helices, rounded offsets are
 * hundreds of 0.3 mm pieces), which the controller streams and plans more smoothly.
 */

export interface P3 {
    x: number;
    y: number;
    z: number;
}

export type Piece =
    | { kind: "line"; to: P3 }
    | { kind: "arc"; to: P3; cx: number; cy: number; clockwise: boolean; points: number };

/** The circle through three points in XY, or undefined when they are (nearly) on a line. */
function circle(a: P3, b: P3, c: P3): { x: number; y: number; r: number } | undefined {
    const d = 2 * (a.x * (b.y - c.y) + b.x * (c.y - a.y) + c.x * (a.y - b.y));
    if (Math.abs(d) < 1e-9) return undefined;
    const a2 = a.x * a.x + a.y * a.y;
    const b2 = b.x * b.x + b.y * b.y;
    const c2 = c.x * c.x + c.y * c.y;
    const x = (a2 * (b.y - c.y) + b2 * (c.y - a.y) + c2 * (a.y - b.y)) / d;
    const y = (a2 * (c.x - b.x) + b2 * (a.x - c.x) + c2 * (b.x - a.x)) / d;
    return { x, y, r: Math.hypot(a.x - x, a.y - y) };
}

/**
 * Whether points[i..j] (the run from `from`) lie on one arc: the circle through the ends and the
 * middle, every point and every chord's middle within `tol` of it, the angle going one way only
 * and less than a full turn, Z linear in the angle.
 */
function fits(
    pts: readonly P3[],
    i: number,
    j: number,
    tol: number,
): { cx: number; cy: number; clockwise: boolean } | undefined {
    const m = (i + j) >> 1;
    const c = circle(pts[i], pts[m], pts[j]);
    if (!c || c.r < 0.3 || c.r > 2000) return undefined;
    let total = 0;
    let dir = 0;
    const angles: number[] = [0];
    for (let k = i + 1; k <= j; k++) {
        const p = pts[k];
        const q = pts[k - 1];
        if (Math.abs(Math.hypot(p.x - c.x, p.y - c.y) - c.r) > tol) return undefined;
        // the chord's middle bulges from the arc by the sagitta: keep it within tolerance too
        const mx = (p.x + q.x) / 2;
        const my = (p.y + q.y) / 2;
        if (Math.abs(Math.hypot(mx - c.x, my - c.y) - c.r) > tol) return undefined;
        const a0 = Math.atan2(q.y - c.y, q.x - c.x);
        const a1 = Math.atan2(p.y - c.y, p.x - c.x);
        let da = a1 - a0;
        while (da > Math.PI) da -= 2 * Math.PI;
        while (da < -Math.PI) da += 2 * Math.PI;
        const s = Math.sign(da);
        if (s === 0) return undefined;
        if (dir === 0) dir = s;
        else if (s !== dir) return undefined;
        total += da;
        angles.push(total);
    }
    if (Math.abs(total) > 2 * Math.PI - 0.05) return undefined;
    // Z: even with the angle (a flat arc, or a helix)
    const z0 = pts[i].z;
    const z1 = pts[j].z;
    for (let k = i + 1; k < j; k++) {
        const want = z0 + ((z1 - z0) * angles[k - i]) / total;
        if (Math.abs(pts[k].z - want) > tol) return undefined;
    }
    return { cx: c.x, cy: c.y, clockwise: dir < 0 };
}

/**
 * A run of straight moves (from `start` through `pts`) as lines and arcs: greedily the longest
 * arc from each point, at least `minPoints` moves long, else a line.
 */
export function fitArcs(start: P3, pts: readonly P3[], tol = 0.005, minPoints = 4): Piece[] {
    const all = [start, ...pts];
    const out: Piece[] = [];
    let i = 0;
    while (i < all.length - 1) {
        let best = -1;
        let bestFit: ReturnType<typeof fits>;
        // grow while it fits (doubling, then back to the last that fitted, then one by one)
        const j = i + minPoints;
        if (j < all.length) {
            let f = fits(all, i, j, tol);
            if (f) {
                best = j;
                bestFit = f;
                let step = 4;
                while (best + 1 < all.length) {
                    const next = Math.min(all.length - 1, best + step);
                    f = fits(all, i, next, tol);
                    if (f) {
                        best = next;
                        bestFit = f;
                        step *= 2;
                    } else if (step > 1) step = Math.max(1, step >> 2);
                    else break;
                }
            }
        }
        if (best > 0 && bestFit) {
            out.push({
                kind: "arc",
                to: all[best],
                cx: bestFit.cx,
                cy: bestFit.cy,
                clockwise: bestFit.clockwise,
                points: best - i,
            });
            i = best;
        } else {
            out.push({ kind: "line", to: all[i + 1] });
            i++;
        }
    }
    return out;
}
