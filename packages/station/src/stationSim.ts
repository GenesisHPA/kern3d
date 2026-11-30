// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { CamTool, ToolKind } from "@chili3d/app/src/cam/camTools";
import { MillSimulation } from "@chili3d/app/src/cam/simulate";
import type { MillMove } from "@chili3d/app/src/cam/toolpath";
import type { Point3, ProgramPath } from "./gcodePath";

/** The cutter assumed when a program does not say: a 3 mm flat end mill. */
export const DEFAULT_DIAMETER = 3;

function tool(name: string, diameter: number, kind: ToolKind, angle = 0): CamTool {
    return {
        id: name,
        number: 0,
        name,
        kind,
        diameter,
        cornerRadius: kind === "ball" ? diameter / 2 : 0,
        angle,
        fluteLength: diameter * 4,
        flutes: 2,
        rpm: 0,
        feed: 0,
        plunge: 0,
        stepDown: 0,
        stepOver: 0,
    };
}

/**
 * A cutter from how a program names it — Kern3D writes `(Карман — T1 Фреза 6 мм Ø6)`,
 * `(change to T2 Сферическая 3 мм, set Z0)`: the diameter from «Ø6» / «6 мм», the kind from the
 * words (сферическая / ball, гравер / V 60°, сверло / drill, фаска / chamfer).
 */
export function toolFromName(name: string, fallback = DEFAULT_DIAMETER): CamTool {
    const d =
        Number(/Ø\s*([\d.]+)/.exec(name)?.[1]) ||
        Number(/([\d.]+)\s*мм/i.exec(name)?.[1]) ||
        Number(/\bD\s*([\d.]+)/i.exec(name)?.[1]) ||
        fallback;
    const n = name.toLowerCase();
    const angle = Number(/(\d+)\s*°/.exec(name)?.[1]) || 0;
    if (/сфер|ball|шар/.test(n)) return tool(name, d, "ball");
    if (/гравер|гравёр|v-?bit|\bv\s*\d|конус/.test(n)) return tool(name, d, "vbit", angle || 60);
    if (/свер|drill/.test(n)) return tool(name, d, "drill", angle || 118);
    if (/фаск|chamfer/.test(n)) return tool(name, d, "chamfer", angle || 90);
    return tool(name, d, "flat");
}

/** The cutter of each program line: the last operation comment or change above it. */
function toolsByLine(lines: readonly string[], fallback: number): CamTool[] {
    let current = tool(`Фреза ${fallback} мм (по умолчанию)`, fallback, "flat");
    const out: CamTool[] = [];
    for (const raw of lines) {
        const line = raw.trim();
        const op = /\bT(\d+)\s+([^()]*?Ø\s*[\d.]+)\s*\)?\s*$/.exec(line);
        const change = /^\(change to T\d+\s*([^,)]*)/i.exec(line);
        if (op) current = toolFromName(op[2], fallback);
        else if (change?.[1].trim()) current = toolFromName(change[1], fallback);
        out.push(current);
    }
    return out;
}

/**
 * The stock as the program cuts it: a height map (from Kern3D's milling preview) the tool's shape
 * is pressed into along the path. The station moves it on to where the real tool is
 * (`follow`), or runs it by itself as a preview before the job (`play`).
 */
export class StockSim {
    readonly sim: MillSimulation;
    /** The stock's top and bottom (work Z, mm). */
    readonly top: number;
    readonly bottom: number;

    /** The cutter of each path segment (by its program line). */
    readonly tools: CamTool[];

    constructor(
        path: ProgramPath,
        lines: readonly string[],
        /** The stock set on the station (work coordinates), when the program fits in it. */
        box?: { min: Point3; max: Point3 },
        diameter = DEFAULT_DIAMETER,
    ) {
        const tools = toolsByLine(lines, diameter);
        const moves: { move: MillMove; tool: CamTool }[] = path.segments.map((s) => ({
            move: { type: s.rapid ? "rapid" : "feed", x: s.to[0], y: s.to[1], z: s.to[2] },
            tool: tools[s.line] ?? tools[tools.length - 1] ?? toolFromName("", diameter),
        }));
        this.tools = moves.map((m) => m.tool);
        let widest = diameter;
        for (const m of moves) widest = Math.max(widest, m.tool.diameter);
        const margin = widest / 2 + 3;
        let cut = { min: path.min, max: path.max };
        // only the cuts set the size: rapids above the stock do not
        const feeds = path.segments.filter((s) => !s.rapid);
        if (feeds.length > 0) {
            const lo: Point3 = [Infinity, Infinity, Infinity];
            const hi: Point3 = [-Infinity, -Infinity, -Infinity];
            for (const s of feeds)
                for (const q of [s.from, s.to])
                    for (let i = 0; i < 3; i++) {
                        lo[i] = Math.min(lo[i], q[i]);
                        hi[i] = Math.max(hi[i], q[i]);
                    }
            cut = { min: lo, max: hi };
        }
        const fits =
            box !== undefined &&
            box.min[0] <= cut.min[0] &&
            box.min[1] <= cut.min[1] &&
            box.max[0] >= cut.max[0] &&
            box.max[1] >= cut.max[1];
        this.top = fits ? box.max[2] : 0;
        this.bottom = fits ? box.min[2] : Math.min(cut.min[2], this.top) - 3;
        const minX = fits ? box.min[0] : cut.min[0] - margin;
        const minY = fits ? box.min[1] : cut.min[1] - margin;
        const width = fits ? box.max[0] - box.min[0] : cut.max[0] - cut.min[0] + 2 * margin;
        const height = fits ? box.max[1] - box.min[1] : cut.max[1] - cut.min[1] + 2 * margin;
        // ~200 thousand cells at most: the station PC redraws it while the job runs
        const cell = Math.max(0.2, Math.sqrt((width * height) / 200_000));
        this.sim = new MillSimulation(
            { minX, minY, width, height, top: this.top, bottom: this.bottom },
            moves,
            cell,
        );
    }
}
