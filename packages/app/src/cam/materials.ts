// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { CamTool } from "./camTools";

/**
 * Cutting data by the material, for small carbide cutters (2–6 mm): the cutting speed Vc
 * (m/min), the feed per tooth as a share of the diameter (fz = k·D, mm), the depth of a pass and
 * the step-over as shares of the diameter. From the handbook tables for carbide end mills
 * (aluminium ~180 m/min, brass ~90, mild steel ~75, plastics ~180; about 0.025 mm a tooth at
 * 3 mm), the depths kept modest for a hobby machine's stiffness. A start, to be tuned on the
 * machine by sound and chips.
 *
 * rpm = Vc·1000 / (π·D), within the spindle's range; feed = rpm · fz · teeth; plunge a third of
 * the feed; finishing passes as the operation sets them.
 */
export interface MaterialPreset {
    id: string;
    vc: number;
    /** fz = this × D, mm a tooth, at most `fzMax`. */
    fzPerD: number;
    fzMax: number;
    /** A pass's depth and the step-over, × D. */
    ap: number;
    ae: number;
}

export const MATERIALS: readonly MaterialPreset[] = [
    { id: "aluminium", vc: 150, fzPerD: 0.008, fzMax: 0.06, ap: 0.3, ae: 0.4 },
    { id: "brass", vc: 90, fzPerD: 0.006, fzMax: 0.05, ap: 0.3, ae: 0.4 },
    { id: "steel", vc: 70, fzPerD: 0.004, fzMax: 0.03, ap: 0.15, ae: 0.3 },
    { id: "stainless", vc: 45, fzPerD: 0.003, fzMax: 0.025, ap: 0.1, ae: 0.25 },
    { id: "plastic", vc: 200, fzPerD: 0.012, fzMax: 0.1, ap: 0.5, ae: 0.5 },
    { id: "acrylic", vc: 150, fzPerD: 0.01, fzMax: 0.08, ap: 0.4, ae: 0.4 },
    { id: "wood", vc: 300, fzPerD: 0.015, fzMax: 0.12, ap: 0.5, ae: 0.5 },
    { id: "mdf", vc: 300, fzPerD: 0.015, fzMax: 0.12, ap: 0.7, ae: 0.5 },
];

/**
 * The tool's cutting data for the material: rpm (within `minRpm`…`maxRpm`), feed and plunge
 * (at most `maxFeed`), depth of a pass and step-over. Angled cutters (V, chamfer) cut with a
 * small tip: their feed halved, their pass shallow; drills at half the speed, plunging as fast
 * as they feed. Knives are left alone.
 */
export function cuttingData(
    tool: CamTool,
    m: MaterialPreset,
    limits: { minRpm: number; maxRpm: number; maxFeed: number },
): Pick<CamTool, "rpm" | "feed" | "plunge" | "stepDown" | "stepOver"> | undefined {
    if (tool.kind === "knife" || !(tool.diameter > 0)) return undefined;
    const d = tool.diameter;
    const drill = tool.kind === "drill";
    const angled = tool.kind === "vbit" || tool.kind === "chamfer";
    const vc = drill ? m.vc * 0.5 : m.vc;
    const rpm = Math.round(Math.max(limits.minRpm, Math.min(limits.maxRpm, (vc * 1000) / (Math.PI * d))));
    const teeth = Math.max(1, tool.flutes || 2);
    const fz = Math.min(m.fzMax, m.fzPerD * d) * (angled ? 0.5 : 1);
    const feed = Math.round(Math.min(limits.maxFeed, rpm * fz * teeth));
    const round2 = (v: number) => Math.round(v * 100) / 100;
    return {
        rpm,
        feed,
        plunge: Math.round(drill ? feed : feed / 3),
        stepDown: round2(Math.max(0.05, d * (angled ? Math.min(m.ap, 0.1) : drill ? 1 : m.ap))),
        stepOver: round2(Math.max(0.05, d * m.ae)),
    };
}
