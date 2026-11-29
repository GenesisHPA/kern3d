// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { Line, Matrix4, XYZ } from "@chili3d/core";
import { describe, expect, test } from "@rstest/core";
import {
    dragStep,
    footOnAxis,
    moveCopyMatrix,
    signedAngleAbout,
    snapToStep,
    worldTurnAngles,
    worldTurnMatrix,
} from "../../src/commands/moveCopyMath";

const zero = { dx: 0, dy: 0, dz: 0, rx: 0, ry: 0, rz: 0 };
const p = (x: number, y: number, z: number) => new XYZ({ x, y, z });

function expectPoint(actual: XYZ, expected: XYZ): void {
    expect(actual.x).toBeCloseTo(expected.x, 9);
    expect(actual.y).toBeCloseTo(expected.y, 9);
    expect(actual.z).toBeCloseTo(expected.z, 9);
}

describe("Move/Copy matrix", () => {
    test("a turn of +90° about Z through the pivot carries +X to +Y around it", () => {
        const pivot = p(10, 0, 0);
        const m = moveCopyMatrix({ ...zero, rz: 90 }, pivot);
        expectPoint(m.ofPoint(p(11, 0, 0)), p(10, 1, 0));
        expectPoint(m.ofPoint(pivot), pivot);
    });

    test("the translation comes after the turn: the pivot lands on pivot + offset", () => {
        const pivot = p(5, 5, 5);
        const m = moveCopyMatrix({ ...zero, dx: 3, dz: -2, rx: 30, ry: 40 }, pivot);
        expectPoint(m.ofPoint(pivot), p(8, 5, 3));
    });

    test("a turn about a picked axis that does not pass the origin keeps that axis fixed", () => {
        // the line x = 10, y = 0, along Y
        const axis = new Line({ point: p(10, 0, 0), direction: XYZ.unitY });
        const m = moveCopyMatrix(zero, p(0, 0, 0), { axis, angle: 180 });
        expectPoint(m.ofPoint(p(10, 7, 0)), p(10, 7, 0));
        expectPoint(m.ofPoint(p(12, 0, 0)), p(8, 0, 0));
        // the X/Y/Z angles are ignored when an axis is picked
        const same = moveCopyMatrix({ ...zero, rx: 45 }, p(0, 0, 0), { axis, angle: 180 });
        expect(same.equals(m)).toBe(true);
    });

    test("a picked axis along an arbitrary direction: 120° about (1,1,1) cycles the axes", () => {
        const axis = new Line({ point: XYZ.zero, direction: p(1, 1, 1) });
        const m = moveCopyMatrix(zero, XYZ.zero, { axis, angle: 120 });
        expectPoint(m.ofPoint(XYZ.unitX), XYZ.unitY);
        expectPoint(m.ofPoint(XYZ.unitY), XYZ.unitZ);
    });

    test.each([
        [0, 0, 90],
        [30, -20, 75],
        [-170, 45, 10],
        [12.5, 0, 0],
    ])("worldTurnAngles inverts worldTurnMatrix for (%f, %f, %f)", (rx, ry, rz) => {
        const angles = worldTurnAngles(worldTurnMatrix(rx, ry, rz, XYZ.zero));
        expect(angles.rx).toBeCloseTo(rx, 6);
        expect(angles.ry).toBeCloseTo(ry, 6);
        expect(angles.rz).toBeCloseTo(rz, 6);
    });

    test("a ring turn composed onto the current one is read back as the same rotation", () => {
        const current = worldTurnMatrix(90, 0, 0, XYZ.zero);
        const turned = current.multiply(Matrix4.fromAxisRad(XYZ.zero, XYZ.unitZ, Math.PI / 4));
        const angles = worldTurnAngles(turned);
        const rebuilt = worldTurnMatrix(angles.rx, angles.ry, angles.rz, XYZ.zero);
        for (const v of [XYZ.unitX, XYZ.unitY, XYZ.unitZ])
            expectPoint(rebuilt.ofVector(v), turned.ofVector(v));
    });

    test("gimbal lock (Y = 90°) still rebuilds the same rotation", () => {
        const m = worldTurnMatrix(20, 90, 30, XYZ.zero);
        const a = worldTurnAngles(m);
        const rebuilt = worldTurnMatrix(a.rx, a.ry, a.rz, XYZ.zero);
        for (const v of [XYZ.unitX, XYZ.unitY, XYZ.unitZ]) expectPoint(rebuilt.ofVector(v), m.ofVector(v));
    });
});

describe("Move/Copy snapping", () => {
    test.each([
        [12.4, 1, 12],
        [12.6, 1, 13],
        [0.3, 0.1, 0.3],
        [-7.4, 5, -5],
        [37, 15, 30],
        [38, 15, 45],
        [3.3333, 0, 3.3333],
    ])("snapToStep(%f, %f) = %f", (value, step, expected) => {
        expect(snapToStep(value, step)).toBe(expected);
    });

    test("Shift is the coarse step, Alt the fine one", () => {
        expect(dragStep("move", { shiftKey: false, altKey: false })).toBe(1);
        expect(dragStep("move", { shiftKey: true, altKey: false })).toBe(10);
        expect(dragStep("move", { shiftKey: false, altKey: true })).toBe(0.1);
        expect(dragStep("turn", { shiftKey: false, altKey: false })).toBe(5);
        expect(dragStep("turn", { shiftKey: true, altKey: false })).toBe(15);
        expect(dragStep("turn", { shiftKey: false, altKey: true })).toBe(1);
    });

    test("signedAngleAbout measures counter-clockwise about the axis, ignoring the axial part", () => {
        expect(signedAngleAbout(XYZ.zero, XYZ.unitZ, p(1, 0, 3), p(0, 1, -2))).toBeCloseTo(90, 9);
        expect(signedAngleAbout(XYZ.zero, XYZ.unitZ, p(1, 0, 0), p(0, -1, 0))).toBeCloseTo(-90, 9);
        expect(signedAngleAbout(XYZ.zero, XYZ.unitZ, p(0, 0, 1), p(1, 0, 0))).toBeUndefined();
    });

    test("footOnAxis drops a point onto the axis", () => {
        const axis = new Line({ point: p(0, 0, 5), direction: XYZ.unitX });
        expectPoint(footOnAxis(axis, p(7, 3, -1)), p(7, 0, 5));
    });
});
