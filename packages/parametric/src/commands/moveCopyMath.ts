// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    CurveUtils,
    type ICircle,
    type IEdge,
    type IFace,
    type ILine,
    type IShape,
    Line,
    Matrix4,
    ShapeTypes,
    XYZ,
} from "@chili3d/core";
import { revolutionAxisOfFace } from "../datum/surfaceGeometry";

/** Offsets and angles of a Move/Copy, in millimetres and degrees. */
export interface MoveCopyValues {
    readonly dx: number;
    readonly dy: number;
    readonly dz: number;
    readonly rx: number;
    readonly ry: number;
    readonly rz: number;
}

/** A turn about a picked axis: the world line and the angle in degrees. */
export interface AxisTurn {
    readonly axis: Line;
    readonly angle: number;
}

const TO_RAD = Math.PI / 180;
const TO_DEG = 180 / Math.PI;
const AXES = [XYZ.unitX, XYZ.unitY, XYZ.unitZ];

/** The turn about the world X, then Y, then Z axis through `pivot` (row vectors: left to right). */
export function worldTurnMatrix(rx: number, ry: number, rz: number, pivot: XYZ): Matrix4 {
    let result = Matrix4.identity();
    const degrees = [rx, ry, rz];
    for (let k = 0; k < 3; k++) {
        if (degrees[k] !== 0)
            result = result.multiply(Matrix4.fromAxisRad(pivot, AXES[k], degrees[k] * TO_RAD));
    }
    return result;
}

/**
 * The world-space move of a Move/Copy: the turn — about the picked axis when there is one,
 * otherwise about the world X, Y, Z axes through `pivot` — then the translation. Matrices
 * compose left to right (row vectors), so the product reads in the order the steps happen.
 */
export function moveCopyMatrix(values: MoveCopyValues, pivot: XYZ, axisTurn?: AxisTurn): Matrix4 {
    const turn =
        axisTurn === undefined
            ? worldTurnMatrix(values.rx, values.ry, values.rz, pivot)
            : axisTurn.angle === 0
              ? Matrix4.identity()
              : Matrix4.fromAxisRad(axisTurn.axis.point, axisTurn.axis.direction, axisTurn.angle * TO_RAD);
    return turn.multiply(Matrix4.fromTranslation(values.dx, values.dy, values.dz));
}

/**
 * The world X/Y/Z angles (degrees, applied X first) of the rotation part of `matrix` — the
 * inverse of `worldTurnMatrix` with the pivot at the origin. A ring drag composes its turn
 * onto the current one and writes the result back through this, so the panel's three angles
 * always describe what is on screen, whichever ring was turned last.
 */
export function worldTurnAngles(matrix: Matrix4): { rx: number; ry: number; rz: number } {
    const ex = matrix.ofVector(XYZ.unitX);
    const ey = matrix.ofVector(XYZ.unitY);
    const ez = matrix.ofVector(XYZ.unitZ);
    const sinB = Math.max(-1, Math.min(1, -ex.z));
    const b = Math.asin(sinB);
    let a: number;
    let c: number;
    if (Math.abs(sinB) > 1 - 1e-12) {
        // gimbal lock: X and Z turn about the same line, put it all on Z
        a = 0;
        c = Math.atan2(-ey.x, ey.y);
    } else {
        a = Math.atan2(ey.z, ez.z);
        c = Math.atan2(ex.y, ex.x);
    }
    const clean = (radians: number) => {
        const value = Math.round(radians * TO_DEG * 1e6) / 1e6;
        return value === 0 ? 0 : value;
    };
    return { rx: clean(a), ry: clean(b), rz: clean(c) };
}

/** `value` on the nearest multiple of `step` (no snapping for a step of 0). */
export function snapToStep(value: number, step: number): number {
    if (!(step > 0)) return value;
    const snapped = Math.round(value / step) * step;
    // strip the binary noise a multiple of 0.1 picks up (0.30000000000000004)
    return Math.round(snapped * 1e6) / 1e6 + 0;
}

/** The step a drag lands on: Shift coarse, Alt fine, otherwise the normal step. */
export function dragStep(kind: "move" | "turn", event: { shiftKey: boolean; altKey: boolean }): number {
    if (kind === "move") return event.shiftKey ? 10 : event.altKey ? 0.1 : 1;
    return event.shiftKey ? 15 : event.altKey ? 1 : 5;
}

/** The signed angle (degrees) from `from` to `to` about `axis`, both measured from `center`. */
export function signedAngleAbout(center: XYZ, axis: XYZ, from: XYZ, to: XYZ): number | undefined {
    const project = (p: XYZ) => {
        const v = p.sub(center);
        return v.sub(axis.multiply(v.dot(axis)));
    };
    const a = project(from);
    const b = project(to);
    if (a.length() < 1e-9 || b.length() < 1e-9) return undefined;
    return Math.atan2(a.cross(b).dot(axis), a.dot(b)) * TO_DEG;
}

/**
 * The axis a picked shape stands for, in world space: a straight edge (a model edge, a sketch
 * line, a construction axis) is its own line; a circular edge turns about its centre and
 * normal; a cylinder, cone, sphere or torus face about its axis. Undefined for anything else.
 */
export function axisOfShape(shape: IShape, transform: Matrix4): Line | undefined {
    let point: XYZ | undefined;
    let direction: XYZ | undefined;
    if (shape.shapeType === ShapeTypes.edge) {
        const curve = (shape as IEdge).curve.basisCurve;
        if (CurveUtils.isLine(curve)) {
            point = (curve as ILine).value(0);
            direction = (curve as ILine).direction;
        } else if (CurveUtils.isCircle(curve)) {
            point = (curve as ICircle).center;
            direction = (curve as ICircle).axis;
        }
    } else if (shape.shapeType === ShapeTypes.face) {
        const axis = revolutionAxisOfFace(shape as IFace);
        if (axis.isOk) {
            point = axis.value.point;
            direction = axis.value.direction;
        }
    }
    if (point === undefined || direction === undefined) return undefined;
    const worldDirection = transform.ofVector(direction).normalize();
    if (worldDirection === undefined) return undefined;
    return new Line({ point: transform.ofPoint(point), direction: worldDirection });
}

/** Whether `shape` gives an axis (the pick filter of «Ось поворота»). */
export function hasAxis(shape: IShape): boolean {
    try {
        return axisOfShape(shape, Matrix4.identity()) !== undefined;
    } catch {
        return false;
    }
}

/** The point of `axis` nearest `point` — where the ring of a picked axis is drawn. */
export function footOnAxis(axis: Line, point: XYZ): XYZ {
    return axis.point.add(axis.direction.multiply(point.sub(axis.point).dot(axis.direction)));
}
