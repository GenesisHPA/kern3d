// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

/** Triangle soups of parts whose every vertex lies on the true surface, for the mesh-recognition tests. */

export type P2 = [number, number];
export type P3 = [number, number, number];

/** A quad strip between two rings of points (same count), closed round, the material to the left. */
export function band(soup: number[], lower: readonly P3[], upper: readonly P3[]): void {
    const n = lower.length;
    for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        soup.push(...lower[i], ...lower[j], ...upper[j]);
        soup.push(...lower[i], ...upper[j], ...upper[i]);
    }
}

/**
 * A box of half sizes (a, b, c) grown by `r` — every edge rounded tangent, every corner a sphere —
 * cut in rings: per rounded corner of a ring `k` facets, `m` rings over each rounding. Every vertex
 * lies on the true surface: 6 planes, 12 cylinders, 8 spheres.
 */
export function roundedBar(a: number, b: number, c: number, r: number, k: number, m: number): number[] {
    const ring = (z: number, rho: number): P3[] => {
        const out: P3[] = [];
        const corners: [number, number, number][] = [
            [a, b, 0],
            [-a, b, Math.PI / 2],
            [-a, -b, Math.PI],
            [a, -b, (3 * Math.PI) / 2],
        ];
        for (const [x, y, start] of corners)
            for (let s = 0; s <= k; s++) {
                const t = start + ((Math.PI / 2) * s) / k;
                out.push([x + rho * Math.cos(t), y + rho * Math.sin(t), z]);
            }
        return out;
    };
    const rings: P3[][] = [];
    for (let i = 0; i <= m; i++) {
        const beta = -Math.PI / 2 + ((Math.PI / 2) * i) / m;
        rings.push(ring(-c + r * Math.sin(beta), r * Math.cos(beta)));
    }
    for (let i = 0; i <= m; i++) {
        const beta = ((Math.PI / 2) * i) / m;
        rings.push(ring(c + r * Math.sin(beta), r * Math.cos(beta)));
    }
    const soup: number[] = [];
    for (let i = 0; i + 1 < rings.length; i++) band(soup, rings[i], rings[i + 1]);
    // the flat caps: the top ring has shrunk to the rectangle (a, b)
    soup.push(a, b, c + r, -a, b, c + r, -a, -b, c + r);
    soup.push(a, b, c + r, -a, -b, c + r, a, -b, c + r);
    soup.push(a, b, -c - r, -a, -b, -c - r, -a, b, -c - r);
    soup.push(a, b, -c - r, a, -b, -c - r, -a, -b, -c - r);
    return soup;
}

/** A cylinder of radius `r` standing on z = 0, its top cut by a plane slanted at `deg` through (0, 0, h). */
export function slantedCylinder(r: number, h: number, deg: number, n: number): number[] {
    const tan = Math.tan((deg * Math.PI) / 180);
    const lower: P3[] = [];
    const upper: P3[] = [];
    for (let i = 0; i < n; i++) {
        const t = (2 * Math.PI * i) / n;
        const [x, y] = [r * Math.cos(t), r * Math.sin(t)];
        lower.push([x, y, 0]);
        upper.push([x, y, h + tan * x]);
    }
    const soup: number[] = [];
    band(soup, lower, upper);
    for (let i = 1; i + 1 < n; i++) {
        soup.push(...upper[0], ...upper[i], ...upper[i + 1]);
        soup.push(...lower[0], ...lower[i + 1], ...lower[i]);
    }
    return soup;
}

/** A closed profile (ρ, z) revolved `n` times about z, counter-clockwise in (ρ, z) = outward normals. */
export function revolveClosed(profile: readonly P2[], n: number): number[] {
    const rings: P3[][] = profile.map(([rho, z]) =>
        Array.from({ length: n }, (_, i) => {
            const t = (2 * Math.PI * i) / n;
            return [rho * Math.cos(t), rho * Math.sin(t), z] as P3;
        }),
    );
    const soup: number[] = [];
    for (let j = 0; j < rings.length; j++) band(soup, rings[(j + 1) % rings.length], rings[j]);
    return soup;
}

/** An open profile from the axis to the axis, revolved (cone, washer with a chamfer…). */
export function revolveOpen(profile: readonly P2[], n: number): number[] {
    const soup: number[] = [];
    const at = (p: P2, i: number): P3 => {
        const t = (2 * Math.PI * i) / n;
        return [p[0] * Math.cos(t), p[0] * Math.sin(t), p[1]];
    };
    for (let j = 0; j + 1 < profile.length; j++)
        for (let i = 0; i < n; i++) {
            const [a, b, c, d] = [
                at(profile[j], i),
                at(profile[j], i + 1),
                at(profile[j + 1], i + 1),
                at(profile[j + 1], i),
            ];
            soup.push(...a, ...d, ...c);
            soup.push(...a, ...c, ...b);
        }
    return soup;
}
