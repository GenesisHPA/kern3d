// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { describe, expect, test } from "@rstest/core";
import { defaultTools } from "../../src/cam/camTools";
import { cuttingData, MATERIALS } from "../../src/cam/materials";

const limits = { minRpm: 1000, maxRpm: 24000, maxFeed: 3000 };
const tools = defaultTools();
const mill6 = tools.find((t) => t.kind === "flat" && t.diameter === 6)!;
const mill3 = tools.find((t) => t.kind === "flat" && t.diameter === 3)!;
const of = (id: string) => MATERIALS.find((m) => m.id === id)!;

describe("cutting data by material", () => {
    test("aluminium, 6 mm 2 flutes: rpm from Vc 150, feed rpm·fz·z, depth 0.3·D", () => {
        const d = cuttingData(mill6, of("aluminium"), limits)!;
        expect(d.rpm).toBe(Math.round((150 * 1000) / (Math.PI * 6))); // ≈ 7958
        expect(d.feed).toBe(Math.round(d.rpm * 0.048 * 2));
        expect(d.stepDown).toBeCloseTo(1.8, 6);
        expect(d.stepOver).toBeCloseTo(2.4, 6);
        expect(d.plunge).toBe(Math.round(d.feed / 3));
    });

    test("steel is slower and shallower than aluminium; small cutters spin faster, within the spindle", () => {
        const al = cuttingData(mill6, of("aluminium"), limits)!;
        const st = cuttingData(mill6, of("steel"), limits)!;
        expect(st.rpm).toBeLessThan(al.rpm);
        expect(st.feed).toBeLessThan(al.feed);
        expect(st.stepDown).toBeLessThan(al.stepDown);
        const wood3 = cuttingData(mill3, of("wood"), limits)!;
        expect(wood3.rpm).toBe(24000); // capped
        expect(wood3.feed).toBeLessThanOrEqual(3000);
    });

    test("a knife is left alone", () => {
        const knife = tools.find((t) => t.kind === "knife")!;
        expect(cuttingData(knife, of("plastic"), limits)).toBeUndefined();
    });
});
