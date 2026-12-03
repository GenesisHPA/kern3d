import { describe, expect, test } from "@rstest/core";
import { type AdaptivePlan, adaptivePlan } from "../../src/cam/adaptive";
import { defaultMillMachine, millProgram } from "../../src/cam/camGcode";
import { type CamTool, defaultTools } from "../../src/cam/camTools";
import { offsetRegion, type Pt } from "../../src/cam/offset";
import { type CamOperation, operationMoves } from "../../src/cam/toolpath";

const rect = (x0: number, y0: number, x1: number, y1: number): Pt[] => [
    { x: x0, y: y0 },
    { x: x1, y: y0 },
    { x: x1, y: y1 },
    { x: x0, y: y1 },
];
const circle = (cx: number, cy: number, r: number, n = 128, cw = false): Pt[] =>
    Array.from({ length: n }, (_, i) => {
        const a = ((cw ? -i : i) / n) * Math.PI * 2;
        return { x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) };
    });

function inside(p: Pt, rings: Pt[][]): boolean {
    let c = false;
    for (const r of rings)
        for (let i = 0, j = r.length - 1; i < r.length; j = i++)
            if (
                r[i].y > p.y !== r[j].y > p.y &&
                p.x < ((r[j].x - r[i].x) * (p.y - r[i].y)) / (r[j].y - r[i].y) + r[i].x
            )
                c = !c;
    return c;
}

/**
 * An independent check on a finer raster than the plan's: the pocket's material, the helix's
 * disc cut first, then the cutter moved along every pass in 0.05 mm steps. Per cut: the new
 * material over its length against the step-over's strip (at the share of the feed the plan gives
 * it), and the cutter's engagement — the arc of its edge in material it has not cut yet, degrees.
 * A link «down» must cut nothing; whatever is left in reach is the plan's rest.
 */
function replay(pocket: Pt[][], plan: AdaptivePlan, radius: number, w: number) {
    const h = 0.04;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const r of pocket)
        for (const p of r) {
            minX = Math.min(minX, p.x - 1);
            minY = Math.min(minY, p.y - 1);
            maxX = Math.max(maxX, p.x + 1);
            maxY = Math.max(maxY, p.y + 1);
        }
    const nx = Math.ceil((maxX - minX) / h);
    const ny = Math.ceil((maxY - minY) / h);
    const mat = new Uint8Array(nx * ny);
    for (let j = 0; j < ny; j++)
        for (let i = 0; i < nx; i++)
            if (inside({ x: minX + i * h, y: minY + j * h }, pocket)) mat[j * nx + i] = 1;
    const at = (x: number, y: number) => {
        const i = Math.round((x - minX) / h);
        const j = Math.round((y - minY) / h);
        return i >= 0 && j >= 0 && i < nx && j < ny ? mat[j * nx + i] : 0;
    };
    const engagement = (c: Pt) => {
        let n = 0;
        for (let k = 0; k < 120; k++) {
            const a = (k / 120) * Math.PI * 2;
            if (at(c.x + (radius - h) * Math.cos(a), c.y + (radius - h) * Math.sin(a))) n++;
        }
        return n * 3;
    };
    const cut = (c: Pt, r: number) => {
        let n = 0;
        const i0 = Math.max(0, Math.floor((c.x - r - minX) / h));
        const i1 = Math.min(nx - 1, Math.ceil((c.x + r - minX) / h));
        const j0 = Math.max(0, Math.floor((c.y - r - minY) / h));
        const j1 = Math.min(ny - 1, Math.ceil((c.y + r - minY) / h));
        for (let j = j0; j <= j1; j++)
            for (let i = i0; i <= i1; i++) {
                const k = j * nx + i;
                if (mat[k] && (minX + i * h - c.x) ** 2 + (minY + j * h - c.y) ** 2 <= r * r) {
                    mat[k] = 0;
                    n++;
                }
            }
        return n * h * h;
    };
    cut(plan.entry, plan.entry.r + radius);
    let load = 0;
    let angle = 0;
    let linkCut = 0;
    let prev: Pt = { x: plan.entry.x + plan.entry.r, y: plan.entry.y };
    for (const pass of plan.passes) {
        const p0 = pass.pts[0];
        if (pass.link === "down") {
            const n = Math.max(1, Math.ceil(Math.hypot(p0.x - prev.x, p0.y - prev.y) / 0.05));
            for (let k = 1; k <= n; k++)
                linkCut += cut(
                    { x: prev.x + ((p0.x - prev.x) * k) / n, y: prev.y + ((p0.y - prev.y) * k) / n },
                    radius,
                );
        }
        // coming down at the start: nothing under the cutter there
        linkCut += cut(p0, radius);
        // the load over a stretch of a third of the radius (a step of the plan's is a sixth): the
        // material per minute against a straight cut a step-over deep at full feed
        const subs: { area: number; time: number; len: number }[] = [];
        for (let i = 1; i < pass.pts.length; i++) {
            const a = pass.pts[i - 1];
            const b = pass.pts[i];
            const len = Math.hypot(b.x - a.x, b.y - a.y);
            const sub = Math.max(1, Math.ceil(len / 0.05));
            for (let k = 1; k <= sub; k++) {
                const c = { x: a.x + ((b.x - a.x) * k) / sub, y: a.y + ((b.y - a.y) * k) / sub };
                angle = Math.max(angle, engagement(c));
                subs.push({ area: cut(c, radius), time: len / sub / pass.feed[i - 1], len: len / sub });
            }
        }
        const win = radius / 3;
        let area = 0;
        let time = 0;
        let len = 0;
        for (let i = 0, j = 0; i < subs.length; i++) {
            area += subs[i].area;
            time += subs[i].time;
            len += subs[i].len;
            while (len - subs[j].len >= win) {
                area -= subs[j].area;
                time -= subs[j].time;
                len -= subs[j].len;
                j++;
            }
            const ld = area / (w * Math.max(time, win));
            load = Math.max(load, ld);
        }
        prev = pass.pts.at(-1) ?? prev;
    }
    // in reach: within the radius of the cutter's area
    const reach = offsetRegion(offsetRegion(pocket, -radius), radius - 0.05);
    let left = 0;
    for (let j = 0; j < ny; j++)
        for (let i = 0; i < nx; i++)
            if (mat[j * nx + i] && inside({ x: minX + i * h, y: minY + j * h }, reach)) left++;
    return { load, angle, linkCut, left: left * h * h };
}

/** What every plan must keep to: inside its area, the load and the engagement bounded, all cut. */
function checked(pocket: Pt[][], radius: number, w: number, climb = true) {
    const centres = offsetRegion(pocket, -radius);
    const plan = adaptivePlan(centres, radius, w, { climb });
    expect(plan).toBeDefined();
    const p = plan as AdaptivePlan;
    // the cutter's centre never out of its area (a hair for the polygon's rounding)
    const grown = offsetRegion(centres, 0.02);
    for (const pass of p.passes) for (const q of pass.pts) expect(inside(q, grown)).toBe(true);
    const r = replay(pocket, p, radius, w);
    // the load as cut (the slowed cuts at their feed): within the step-over, a margin for the rasters
    expect(r.load).toBeLessThan(1.3);
    // a straight cut a step-over deep engages acos(1 − w/r) (here 40–46°); a slot, half round
    expect(r.angle).toBeLessThan(90);
    // links at depth cross cleared ground only
    expect(r.linkCut).toBeLessThan(0.05);
    return { plan: p, ...r };
}

describe("adaptive clearing", () => {
    test("a square pocket round a round island: inside the area, the load bounded, all cut", () => {
        const { plan, left } = checked([rect(0, 0, 60, 60), circle(30, 30, 7, 128, true)], 5, 1.5);
        expect(plan.rest).toBeLessThan(plan.total * 0.01);
        expect(left).toBeLessThan(plan.total * 0.01);
    });

    test("an L-shaped pocket: its inside corner is no full-width cut", () => {
        const L: Pt[] = [
            { x: 0, y: 0 },
            { x: 50, y: 0 },
            { x: 50, y: 20 },
            { x: 20, y: 20 },
            { x: 20, y: 50 },
            { x: 0, y: 50 },
        ];
        const { plan, left } = checked([L], 3, 0.9);
        expect(left).toBeLessThan(plan.total * 0.01);
    });

    test("two rooms joined by a channel a little wider than the cutter: no slot through it", () => {
        const pocket: Pt[] = [
            { x: 0, y: 0 },
            { x: 30, y: 0 },
            { x: 30, y: 12 },
            { x: 45, y: 12 },
            { x: 45, y: 0 },
            { x: 75, y: 0 },
            { x: 75, y: 30 },
            { x: 45, y: 30 },
            { x: 45, y: 18 },
            { x: 30, y: 18 },
            { x: 30, y: 30 },
            { x: 0, y: 30 },
        ];
        // the channel 6 wide for a Ø4 at 0.8 a step: the cutter has 2 mm to weave in
        const { plan, left } = checked([pocket], 2, 0.8);
        expect(left).toBeLessThan(plan.total * 0.01);
    });

    test("two islands a little more than the cutter apart: the gap between them taken in arcs too", () => {
        const pocket = [rect(0, 0, 70, 40), circle(25, 20, 8, 96, true), circle(48, 20, 8, 96, true)];
        // the gap 7 wide for a Ø6 at 0.9 a step
        const { plan, left } = checked(pocket, 3, 0.9);
        expect(left).toBeLessThan(plan.total * 0.01);
    });

    test("conventional milling goes the other way round", () => {
        const a = checked([rect(0, 0, 40, 40)], 3, 1, true).plan;
        const b = checked([rect(0, 0, 40, 40)], 3, 1, false).plan;
        // the first walk round the helix: anticlockwise climbing, clockwise not
        const turn = (pts: Pt[]) => {
            let s = 0;
            for (let i = 2; i < Math.min(pts.length, 40); i++) {
                const u = { x: pts[i - 1].x - pts[i - 2].x, y: pts[i - 1].y - pts[i - 2].y };
                const v = { x: pts[i].x - pts[i - 1].x, y: pts[i].y - pts[i - 1].y };
                s += u.x * v.y - u.y * v.x;
            }
            return s;
        };
        expect(turn(a.passes[0].pts)).toBeGreaterThan(0);
        expect(turn(b.passes[0].pts)).toBeLessThan(0);
    });

    test("an area too narrow for the helix gets no plan (the rings cut it)", () => {
        // a slot 11 wide for a Ø10: the centres a 1 mm strip
        const centres = offsetRegion([rect(0, 0, 50, 11)], -5);
        expect(adaptivePlan(centres, 5, 1.5, { climb: true })).toBeUndefined();
    });
});

describe("adaptive pocket in the program", () => {
    const tool: CamTool = { ...defaultTools()[0], kind: "flat", diameter: 6, stepDown: 3, stepOver: 1.2 };
    const box = { minX: 0, minY: 0, width: 70, height: 70, top: 0, bottom: -20 };
    const L: Pt[] = [
        { x: 5, y: 5 },
        { x: 55, y: 5 },
        { x: 55, y: 25 },
        { x: 25, y: 25 },
        { x: 25, y: 55 },
        { x: 5, y: 55 },
    ];
    const pocket = (more: Partial<CamOperation>): CamOperation => ({
        id: "o",
        name: "test",
        kind: "pocket",
        toolId: tool.id,
        depth: 6,
        side: "outside",
        climb: true,
        ramp: false,
        allowance: 0,
        tabs: { count: 0, width: 3, height: 1 },
        peck: 0,
        rings: [L],
        points: [],
        ...more,
    });

    test("helix in at every level, arcs written as G2/G3, nothing cut outside the pocket, no rapid through stock", () => {
        const op = pocket({ adaptive: true });
        const moves = operationMoves(op, tool, { safeZ: 5, clearance: 1 });
        const rings = operationMoves(pocket({}), tool, { safeZ: 5, clearance: 1 });
        // not the rings
        expect(moves.length).not.toBe(rings.length);
        // the cutter goes down only along the helix (and at plunge feed over cleared ground)
        const zs = [...new Set(moves.filter((m) => m.type === "feed").map((m) => m.z))];
        expect(zs.filter((z) => z < -3 - 1e-6 && z > -6 + 1e-6).length).toBeGreaterThan(10);
        // as gently as a ramp (4°), on a circle a third of the cutter or so across, inside the area
        let prev = moves[0];
        for (const m of moves) {
            const run = Math.hypot(m.x - prev.x, m.y - prev.y);
            if (m.type === "feed" && m.z < prev.z - 1e-9)
                expect(prev.z - m.z).toBeLessThanOrEqual(run * Math.tan((4 * Math.PI) / 180) + 1e-6);
            prev = m;
        }
        // inside the pocket's centres everywhere it cuts
        const grown = offsetRegion(offsetRegion([L], -3), 0.02);
        for (const m of moves) if (m.type !== "rapid" && m.z < 0) expect(inside(m, grown)).toBe(true);
        const p = millProgram([op], [tool], defaultMillMachine(), undefined, box);
        expect(p.gcode).toMatch(/\nG[23] /);
        // the stock map had nothing to lift: every link the plan made is clear
        expect(p.madeSafe).toBe(0);
        // the floor: all the pocket's reach cut to −6
        expect(Math.min(...moves.map((m) => m.z))).toBeCloseTo(-6, 6);
    });

    test("off by default: the rings as before; an area too narrow for it: rings too", () => {
        const off = operationMoves(pocket({}), tool, { safeZ: 5, clearance: 1 });
        const no = operationMoves(pocket({ adaptive: false }), tool, { safeZ: 5, clearance: 1 });
        expect(no).toEqual(off);
        const slot = [rect(0, 0, 50, 6.5)];
        expect(
            operationMoves(pocket({ adaptive: true, rings: slot }), tool, { safeZ: 5, clearance: 1 }),
        ).toEqual(operationMoves(pocket({ rings: slot }), tool, { safeZ: 5, clearance: 1 }));
    });
});
