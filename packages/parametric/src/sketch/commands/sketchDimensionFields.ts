// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { DimensionFieldReading, DimensionFieldsData, I18nKeys, Plane, XYZ } from "@chili3d/core";
import { toUV, toWorld } from "../sketchModel";

/**
 * The on-canvas dimension fields of the sketch drawing tools: for each tool, which sizes its
 * pick states, how each reads off the pointer, and where the pick goes once some are typed.
 *
 * Everything is worked in the sketch's own (u, v), so an angle is measured from the sketch's
 * X axis — the same axis a typed angle's constraint is then stated against.
 */

const EPSILON = 1e-9;

type UV = [number, number];

/** A world direction from a (u, v) one. */
function worldDirection(plane: Plane, du: number, dv: number): XYZ {
    return plane.xvec.multiply(du).add(plane.yvec.multiply(dv));
}

/** An angle in degrees, in [0, 360). */
function degrees(radians: number): number {
    const value = (radians * 180) / Math.PI;
    return ((value % 360) + 360) % 360;
}

/** Which way a typed size goes along an axis: the pointer's side of the reference, the positive one when it is on it. */
function sideOf(offset: number): 1 | -1 {
    return offset < -EPSILON ? -1 : 1;
}

export interface PolarFieldsOptions {
    /** The mark of the size field («», «Ø», «R»). */
    readonly label: string;
    /** The size shown is the distance times this: 2 for a diameter. */
    readonly scale?: number;
    /** Whether an angle field follows the size (a line, an ellipse's major axis). */
    readonly angle?: boolean;
    /** Where the size field sits: halfway out (a line, a radius) or at the point itself. */
    readonly at?: "middle" | "end";
    readonly hint: I18nKeys;
}

/**
 * A size measured out from a reference point, and optionally the direction it goes in: a line's
 * length and angle, a circle's diameter, an arc's radius. A typed size holds the distance and
 * leaves the direction to the pointer; a typed angle holds the direction and leaves the
 * distance to the pointer, read along that direction.
 */
export function polarFields(
    plane: Plane,
    reference: () => XYZ,
    options: PolarFieldsOptions,
): DimensionFieldsData {
    const scale = options.scale ?? 1;
    const measure = (point: XYZ) => {
        const [u0, v0] = toUV(plane, reference());
        const [u, v] = toUV(plane, point);
        return { origin: [u0, v0] as UV, du: u - u0, dv: v - v0 };
    };
    return {
        fields: [
            { label: options.label, measurement: options.label === "Ø" ? "diameter" : "length" },
            ...(options.angle ? [{ label: "∠", measurement: "angle" as const }] : []),
        ],
        hint: options.hint,
        read: (point) => {
            const { origin, du, dv } = measure(point);
            const length = Math.hypot(du, dv);
            const along = length > EPSILON ? [du / length, dv / length] : [1, 0];
            const at = options.at === "end" ? 1 : 0.5;
            const readings: DimensionFieldReading[] = [
                {
                    value: length * scale,
                    anchor: toWorld(plane, origin[0] + du * at, origin[1] + dv * at),
                    side: worldDirection(plane, -along[1], along[0]),
                },
            ];
            if (options.angle) {
                readings.push({
                    value: degrees(Math.atan2(dv, du)),
                    anchor: point,
                    side: worldDirection(plane, along[0], along[1]),
                });
            }
            return readings;
        },
        apply: (point, values) => {
            const origin = toUV(plane, reference());
            const { du, dv } = point === undefined ? { du: 0, dv: 0 } : measure(point);
            const distance = Math.hypot(du, dv);
            const typedAngle = options.angle ? values[1] : undefined;
            const direction =
                typedAngle !== undefined
                    ? (typedAngle * Math.PI) / 180
                    : distance > EPSILON
                      ? Math.atan2(dv, du)
                      : 0;
            const [cu, cv] = [Math.cos(direction), Math.sin(direction)];
            let length = distance;
            if (values[0] !== undefined) length = values[0] / scale;
            else if (typedAngle !== undefined) {
                // the pointer's reach along the typed direction, so the line stays where it points
                const reach = du * cu + dv * cv;
                if (reach > EPSILON) length = reach;
            }
            return toWorld(plane, origin[0] + cu * length, origin[1] + cv * length);
        },
    };
}

/**
 * A rectangle's width and height, from its first corner: the width under the bottom edge, the
 * height beside the edge the pointer is on. A typed size holds that side's length and goes the
 * pointer's way from the first corner; the side not typed is the pointer's.
 */
export function rectangleFields(plane: Plane, first: () => XYZ): DimensionFieldsData {
    return {
        fields: [
            { label: "↔", measurement: "length" },
            { label: "↕", measurement: "length" },
        ],
        hint: "prompt.fields.rectangle",
        read: (point) => {
            const [u1, v1] = toUV(plane, first());
            const [u2, v2] = toUV(plane, point);
            const bottom = Math.min(v1, v2);
            return [
                {
                    value: Math.abs(u2 - u1),
                    anchor: toWorld(plane, (u1 + u2) / 2, bottom),
                    side: worldDirection(plane, 0, -1),
                },
                {
                    value: Math.abs(v2 - v1),
                    anchor: toWorld(plane, u2, (v1 + v2) / 2),
                    side: worldDirection(plane, sideOf(u2 - u1), 0),
                },
            ];
        },
        apply: (point, values) => {
            const [u1, v1] = toUV(plane, first());
            const [u2, v2] = point === undefined ? [u1, v1] : toUV(plane, point);
            const [width, height] = values;
            return toWorld(
                plane,
                width === undefined ? u2 : u1 + sideOf(u2 - u1) * width,
                height === undefined ? v2 : v1 + sideOf(v2 - v1) * height,
            );
        },
    };
}

/**
 * An arc's sweep, once its centre and start are placed: the angle from the start, counter-
 * clockwise, to the end. A typed sweep puts the end on the arc's circle that far round.
 */
export function arcSweepFields(plane: Plane, center: () => XYZ, start: () => XYZ): DimensionFieldsData {
    const frame = () => {
        const [cu, cv] = toUV(plane, center());
        const [su, sv] = toUV(plane, start());
        return { cu, cv, radius: Math.hypot(su - cu, sv - cv), a0: Math.atan2(sv - cv, su - cu) };
    };
    const onCircle = (angle: number) => {
        const { cu, cv, radius } = frame();
        return toWorld(plane, cu + radius * Math.cos(angle), cv + radius * Math.sin(angle));
    };
    return {
        fields: [{ label: "∠", measurement: "angle" }],
        hint: "prompt.fields.arcSweep",
        read: (point) => {
            const { cu, cv, a0 } = frame();
            const [u, v] = toUV(plane, point);
            let sweep = degrees(Math.atan2(v - cv, u - cu) - a0);
            if (sweep < EPSILON) sweep = 360;
            const middle = a0 + (sweep * Math.PI) / 360;
            return [
                {
                    value: sweep,
                    anchor: onCircle(middle),
                    side: worldDirection(plane, Math.cos(middle), Math.sin(middle)),
                },
            ];
        },
        apply: (point, values) => {
            const sweep = values[0];
            if (sweep === undefined) return point ?? start();
            return onCircle(frame().a0 + (sweep * Math.PI) / 180);
        },
    };
}

/**
 * A regular polygon's size and side count, from its centre. The size is the distance the pick
 * measures (to a vertex inscribed, to an edge's middle circumscribed); a typed side count is
 * handed to `setSides` for the preview and the build to take, and `undefined` hands it back.
 */
export function polygonFields(
    plane: Plane,
    center: () => XYZ,
    sides: () => number,
    setSides: (sides: number | undefined) => void,
): DimensionFieldsData {
    const size = polarFields(plane, center, { label: "R", hint: "prompt.fields.polygon" });
    return {
        fields: [...size.fields, { label: "N", measurement: "count" }],
        hint: size.hint,
        read: (point) => [
            ...size.read(point),
            { value: sides(), anchor: center(), side: worldDirection(plane, 0, -1) },
        ],
        apply: (point, values) => {
            const count = values[1];
            setSides(
                count !== undefined && Number.isFinite(count) && count >= 3 ? Math.floor(count) : undefined,
            );
            return size.apply(point, [values[0]]);
        },
    };
}

/**
 * An ellipse's minor radius, once its centre and major-axis point are placed: the pointer's
 * distance from the major axis. A typed radius goes the pointer's side of it.
 */
export function ellipseMinorFields(plane: Plane, center: () => XYZ, major: () => XYZ): DimensionFieldsData {
    const frame = () => {
        const [cu, cv] = toUV(plane, center());
        const [mu, mv] = toUV(plane, major());
        const length = Math.hypot(mu - cu, mv - cv);
        const perp: UV = length > EPSILON ? [-(mv - cv) / length, (mu - cu) / length] : [0, 1];
        return { cu, cv, perp };
    };
    const offset = (point: XYZ) => {
        const { cu, cv, perp } = frame();
        const [u, v] = toUV(plane, point);
        return (u - cu) * perp[0] + (v - cv) * perp[1];
    };
    return {
        fields: [{ label: "r", measurement: "length" }],
        hint: "prompt.fields.ellipseMinor",
        read: (point) => {
            const { cu, cv, perp } = frame();
            const minor = offset(point);
            const side = sideOf(minor);
            return [
                {
                    value: Math.abs(minor),
                    anchor: toWorld(plane, cu + (perp[0] * minor) / 2, cv + (perp[1] * minor) / 2),
                    side: worldDirection(plane, perp[1] * side, -perp[0] * side),
                },
            ];
        },
        apply: (point, values) => {
            const minor = values[0];
            if (minor === undefined) return point ?? major();
            const { cu, cv, perp } = frame();
            const side = point === undefined ? 1 : sideOf(offset(point));
            return toWorld(plane, cu + perp[0] * side * minor, cv + perp[1] * side * minor);
        },
    };
}
