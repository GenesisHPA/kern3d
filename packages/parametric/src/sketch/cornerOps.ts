// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { I18n, Precision, Result, XY } from "@chili3d/core";
import { isSlideSafeSlot } from "./entityEditOps";
import { type SketchOperationResult, SketchSolveError } from "./sketchError";
import {
    arcAngles,
    ConstraintKind,
    isDatumEntityId,
    pointRefKey,
    type SketchConstraintData,
    type SketchPointRef,
} from "./sketchModel";
import type { SketchSolver } from "./solver";
import { areParallel, centerRef, lineRefs, tangentConstraintFor } from "./solverEntities";

/**
 * A corner of two sketch lines — the endpoints the two lines share, plus the
 * endpoint each keeps. `jointIds` are the P2PCoincident constraints holding the
 * two corner endpoints together; a fillet/chamfer replaces the corner, so they go
 * with it (the same thing Onshape does when a vertex is consumed).
 */
export interface SketchCorner {
    line1: number;
    line2: number;
    /** line1's endpoint at the corner. */
    ref1: SketchPointRef;
    /** line2's endpoint at the corner. */
    ref2: SketchPointRef;
    /** line1's other endpoint, which the trim leaves in place. */
    far1: SketchPointRef;
    /** line2's other endpoint. */
    far2: SketchPointRef;
    jointIds: number[];
}

export interface FilletCornerOptions {
    readonly method: "fillet";
    /** Fillet radius, in sketch units. */
    readonly radius: number;
}

export interface ChamferCornerOptions {
    readonly method: "chamfer";
    /** Equal setback distance along both lines, in sketch units. */
    readonly distance: number;
}

export type CornerOptions = FilletCornerOptions | ChamferCornerOptions;

/**
 * A dimension an op left behind that wants an explicit label placement: its anchor is
 * a vector from the arc's center, so the caller can put the label on the outside of
 * the corner instead of wherever the shared default happens to fall.
 */
export interface CornerLabel {
    constraintId: number;
    /** From the arc's center toward the outside of the corner. */
    offset: XY;
}

/**
 * Slots that read a corner end as one end of a *segment* — a stretch of the line between its
 * two points, not its infinite extent — and so neither survive the trim nor can be handed to
 * the virtual corner: the solver takes a segment only as two points of one line (or of one
 * entity), and the virtual corner is a point of its own. A corner carrying one is refused.
 */
const SEGMENT_SLOTS: ReadonlyMap<ConstraintKind, ReadonlySet<number>> = new Map([
    [ConstraintKind.Midpoint, new Set([1, 2])],
    [ConstraintKind.EqualLength, new Set([0, 1, 2, 3])],
]);

function toXY(point: [number, number]): XY {
    return new XY(point[0], point[1]);
}

function oppositeIndex(pointIndex: number): number {
    return pointIndex === 0 ? 1 : 0;
}

/**
 * Every corner `lineIds` form among themselves — one per pair of lines sharing an
 * endpoint. Lines that are not lines, or that are datum/external (never movable),
 * drop out. Returns an error instead of silently skipping when a corner exists but
 * cannot be trimmed, so a batch never half-applies.
 */
export function findCorners(
    solver: SketchSolver,
    lineIds: readonly number[],
    tolerance: number,
): Result<SketchCorner[]> {
    const constraints = solver.toData().constraints;
    const lines = [...new Set(lineIds)].filter(
        (id) => solver.entity(id)?.type === "line" && !solver.isFixed(id),
    );
    const corners: SketchCorner[] = [];
    for (let i = 0; i < lines.length; i++) {
        for (let j = i + 1; j < lines.length; j++) {
            const found = cornerBetween(solver, constraints, lines[i], lines[j], tolerance);
            if (!found.isOk) return Result.err(found.error);
            const corner = found.value;
            if (corner === undefined) continue;
            const confirmed = confirmCorner(solver, constraints, corner);
            if (!confirmed.isOk) return Result.err(confirmed.error);
            corners.push(corner);
        }
    }
    return Result.ok(corners);
}

/**
 * Whether the constraint is the gap between two parallel lines, read as a point-to-line
 * distance — the shape `dimensionInference` makes of a parallel pair (`buildLineGap`), because
 * garlic has no line-to-line distance of its own.
 *
 * A trim leaves it alone for the same reason a direction is (`isSlideSafeSlot`): it reads only
 * the two lines' infinite extents. The trim slides each endpoint along the line it belongs to,
 * and across two lines that stay parallel the gap is the same from anywhere along either one.
 *
 * Unlike those, this cannot be answered by the kind alone. A `P2LDistance` to a line that is
 * *not* parallel is exactly the constraint a trim does break — sliding the point along its own
 * line moves it nearer the other one — so the parallelism is the whole of the test.
 */
function isLineGapDistance(solver: SketchSolver, constraint: SketchConstraintData): boolean {
    if (constraint.kind !== ConstraintKind.P2LDistance || constraint.refs.length !== 3) return false;
    const [point, first, second] = constraint.refs;
    if (first.entityId !== second.entityId) return false;
    return areParallel(solver, point.entityId, first.entityId);
}

/**
 * The corner two lines share, or `undefined` when they share none. The coincidence
 * constraint is read first — it names the two endpoints exactly — with a positional
 * comparison as the fallback for lines that were never constrained together.
 */
function cornerBetween(
    solver: SketchSolver,
    constraints: readonly SketchConstraintData[],
    line1: number,
    line2: number,
    tolerance: number,
): Result<SketchCorner | undefined> {
    const joint = constraints.find(
        (c) => c.kind === ConstraintKind.P2PCoincident && joinsLines(c.refs, line1, line2),
    );
    if (joint !== undefined) {
        return Result.ok(cornerFrom(line1, line2, [joint.refs[0], joint.refs[1]], [joint.id]));
    }
    const pairs = endpointPairs(line1, line2).filter(
        ([a, b]) => toXY(solver.pointOf(a)).distanceTo(toXY(solver.pointOf(b))) <= tolerance,
    );
    if (pairs.length === 0) return Result.ok(undefined);
    if (pairs.length > 1) {
        return Result.err(I18n.translate("error.sketch.twoLinesAreCoincidentEndEnd"));
    }
    return Result.ok(cornerFrom(line1, line2, pairs[0], []));
}

/** The four ways an endpoint of `line1` can meet one of `line2`. */
function endpointPairs(line1: number, line2: number): [SketchPointRef, SketchPointRef][] {
    const pairs: [SketchPointRef, SketchPointRef][] = [];
    for (const i1 of [0, 1]) {
        for (const i2 of [0, 1]) {
            pairs.push([
                { entityId: line1, pointIndex: i1 },
                { entityId: line2, pointIndex: i2 },
            ]);
        }
    }
    return pairs;
}

/** Whether a two-ref constraint joins one endpoint of each line, whichever way round. */
function joinsLines(refs: readonly SketchPointRef[], line1: number, line2: number): boolean {
    if (refs.length !== 2) return false;
    const ids = refs.map((r) => r.entityId).sort((a, b) => a - b);
    return ids[0] === Math.min(line1, line2) && ids[1] === Math.max(line1, line2);
}

/** Normalizes a corner's two refs so `ref1` belongs to `line1`, and derives the far ends. */
function cornerFrom(
    line1: number,
    line2: number,
    refs: [SketchPointRef, SketchPointRef],
    jointIds: number[],
): SketchCorner {
    const ref1 = refs[0].entityId === line1 ? refs[0] : refs[1];
    const ref2 = ref1 === refs[0] ? refs[1] : refs[0];
    return {
        line1,
        line2,
        ref1,
        ref2,
        far1: { entityId: line1, pointIndex: oppositeIndex(ref1.pointIndex) },
        far2: { entityId: line2, pointIndex: oppositeIndex(ref2.pointIndex) },
        jointIds,
    };
}

/**
 * What a corner trim does to one constraint on the corner. `keep`: the trim cannot break it —
 * the joint it consumes, a gap between parallel lines (`isLineGapDistance`), or the corner end
 * only in a slot that reads its line's infinite extent (a direction, a tangency, the line of a
 * point-on-line; `isSlideSafeSlot`), which sliding the end along its own line leaves alone.
 * That is also what makes a second pass over the same profile work: a filleted corner leaves a
 * `TangentLineArc` on each of its lines, naming the *far* corner the next fillet trims.
 *
 * `move`: the constraint is about the corner point itself — a length to it, a coincidence with
 * the origin or another point, a fix, a distance from somewhere — and moves to the virtual
 * sharp corner (`anchorVirtualCorner`); `slots` are the ref indexes to re-point.
 *
 * `blocked`: it cannot be moved — it reads the corner end as one end of a segment
 * (`SEGMENT_SLOTS`), or it reads both corner ends as points, which would collapse into the one
 * virtual corner and leave it measuring a point against itself.
 */
type CornerConstraintFate = { kind: "keep" } | { kind: "move"; slots: number[] } | { kind: "blocked" };

function cornerConstraintFate(
    solver: SketchSolver,
    constraint: SketchConstraintData,
    corner: SketchCorner,
): CornerConstraintFate {
    const ends = [pointRefKey(corner.ref1), pointRefKey(corner.ref2)];
    if (corner.jointIds.includes(constraint.id) || joinsCornerEnds(constraint, ends)) return { kind: "keep" };
    if (isLineGapDistance(solver, constraint)) return { kind: "keep" };
    const slots: number[] = [];
    const movedEnds = new Set<string>();
    for (const [index, ref] of constraint.refs.entries()) {
        const key = pointRefKey(ref);
        if (!ends.includes(key) || isSlideSafeSlot(constraint.kind, index)) continue;
        if (SEGMENT_SLOTS.get(constraint.kind)?.has(index)) return { kind: "blocked" };
        slots.push(index);
        movedEnds.add(key);
    }
    if (slots.length === 0) return { kind: "keep" };
    return movedEnds.size > 1 ? { kind: "blocked" } : { kind: "move", slots };
}

/** Whether the constraint holds the two corner endpoints together (the joint, or a copy of it). */
function joinsCornerEnds(constraint: SketchConstraintData, ends: readonly string[]): boolean {
    if (constraint.kind !== ConstraintKind.P2PCoincident || constraint.refs.length !== 2) return false;
    return constraint.refs.map(pointRefKey).sort().join("|") === [...ends].sort().join("|");
}

/**
 * Whether the corner can be replaced: no profile curve other than the two lines may hang
 * off it (a standalone point or the datum origin may — its coincidence moves to the virtual
 * corner like any other constraint on the corner point), and no constraint on the corner may
 * be one the virtual corner cannot stand in for (`cornerConstraintFate`).
 */
function confirmCorner(
    solver: SketchSolver,
    constraints: readonly SketchConstraintData[],
    corner: SketchCorner,
): Result<void> {
    const own = new Set([corner.line1, corner.line2]);
    // both endpoints, not just ref1: when a joint constraint holds the corner together
    // the two refs share one coincident group, but a corner found positionally has them
    // in separate groups, and an entity hanging off ref2 alone would be dragged along
    for (const ref of [corner.ref1, corner.ref2].flatMap((r) => solver.coincidentGroup(r))) {
        if (own.has(ref.entityId) || isDatumEntityId(ref.entityId)) continue;
        if (solver.entity(ref.entityId)?.type === "point") continue;
        return Result.err(I18n.translate("error.sketch.cornerJoinsAnotherEntityTrimThat"));
    }
    for (const constraint of constraints) {
        if (cornerConstraintFate(solver, constraint, corner).kind !== "blocked") continue;
        return Result.err(
            I18n.translate(
                "error.sketch.cornerCarriesConstraintThatTrimWould{0}",
                ConstraintKind[constraint.kind],
            ),
        );
    }
    return Result.ok(undefined);
}

/**
 * Keeps the design intent of a corner the op is about to cut away: every constraint that
 * pinned or measured the corner point — the side lengths, a coincidence with the origin or
 * another point, a fix, a horizontal/vertical distance — is moved onto a construction point
 * at the virtual sharp corner, held on both side lines. Left on the trimmed endpoints, those
 * constraints made the solve drag the endpoint — and the whole side with it — back by the
 * setback: a fillet at a corner on the origin shifted the profile by its radius.
 *
 * The constraints keep their ids (`replaceConstraint`), so their dimension labels stay where
 * the user put them and still read the same value. A corner nothing pins gets no point at all,
 * so a plain profile comes out exactly as before. Returns the point's ref, or `undefined` when
 * none was needed. Must run before the trim moves the endpoints: `p` is the corner as it was.
 *
 * `ownPins` are the side lengths an earlier chamfer of the same batch pinned: they name this
 * corner too, but they are the batch's own bookkeeping rather than anything the user asked
 * for, so on their own they call for no virtual corner (the chamfer re-dimensions them,
 * `pinLength`). When something else does, they move with the rest: measured to the sharp
 * corner they still read exactly the length they were given.
 */
function anchorVirtualCorner(
    solver: SketchSolver,
    corner: SketchCorner,
    p: XY,
    ownPins: ReadonlySet<number> = new Set(),
): SketchPointRef | undefined {
    const moves: { constraint: SketchConstraintData; slots: number[] }[] = [];
    for (const constraint of solver.toData().constraints) {
        const fate = cornerConstraintFate(solver, constraint, corner);
        if (fate.kind === "move") moves.push({ constraint, slots: fate.slots });
    }
    if (moves.every(({ constraint }) => ownPins.has(constraint.id))) return undefined;

    const pointId = solver.addPoint(p.x, p.y);
    solver.setConstruction(pointId, true);
    const virtual: SketchPointRef = { entityId: pointId, pointIndex: 0 };
    const seen = new Set<string>();
    for (const { constraint, slots } of moves) {
        const refs = constraint.refs.map((r, index) => (slots.includes(index) ? virtual : r));
        // the two ends collapse into one point: a coincidence of each with the origin
        // comes out as the same constraint twice, which the solve would read as redundant
        const signature = `${constraint.kind}:${refs.map(pointRefKey).sort().join("|")}`;
        if (seen.has(signature)) {
            solver.removeConstraint(constraint.id);
            continue;
        }
        seen.add(signature);
        const { id, ...rest } = constraint;
        solver.replaceConstraint(id, { ...rest, refs });
    }
    // the virtual corner stays where the two sides (as infinite lines) cross, so it follows
    // the profile and the profile follows whatever pins it
    for (const line of [corner.line1, corner.line2]) {
        solver.addConstraint({ kind: ConstraintKind.PointOnLine, refs: [virtual, ...lineRefs(line)] });
    }
    return virtual;
}

/**
 * Replaces every corner in `corners` with a fillet or a chamfer, all in one shot:
 * anything that fails — a radius that does not fit, a solve that comes back
 * conflicting — rolls the whole batch back, so the sketch is never left half
 * converted. The caller solves and commits through the editor afterwards.
 *
 * Corners are applied in order rather than all at once: one line can own two of
 * them (one per endpoint), and the second must measure the line as the first left
 * it, or two fillets could each fit alone while together overrunning the line.
 * Returns one label placement per fillet radius; a chamfer has none of its own.
 */
export function applyCornerOps(
    solver: SketchSolver,
    corners: readonly SketchCorner[],
    options: CornerOptions,
): SketchOperationResult<CornerLabel[]> {
    const snapshot = solver.toData();
    const labels: CornerLabel[] = [];
    // the side lengths this batch's chamfers pin, so a second corner on the same line
    // re-dimensions the pin rather than reading it as the user's (see `anchorVirtualCorner`)
    const ownPins = new Set<number>();
    for (const corner of corners) {
        const applied =
            options.method === "fillet"
                ? applyFillet(solver, corner, options.radius)
                : applyChamfer(solver, corner, options.distance, ownPins);
        if (!applied.isOk) {
            solver.reset(snapshot);
            return Result.err(applied.error);
        }
        if (applied.value !== undefined) labels.push(applied.value);
    }
    const outcome = solver.solve(true);
    if (outcome.result === "Conflicting" || outcome.result === "Diverged" || outcome.result === "Stalled") {
        solver.reset(snapshot);
        return Result.err(
            new SketchSolveError(
                I18n.translate("error.sketch.sketchCouldNotSolveAfterChange{0}", outcome.result),
            ),
        );
    }
    return Result.ok(labels);
}

/** Center plus the two tangent points of the fillet arc at `corner`. */
interface FilletGeometry {
    center: XY;
    /** Tangent point on line1. */
    t1: XY;
    /** Tangent point on line2. */
    t2: XY;
    /** From the center out through the corner — where the radius label belongs. */
    outward: XY;
    /**
     * Whether the arc runs T1 → T2 (so the start sits on line1's ref). The arc's
     * minor sweep is π−θ whichever way the corner turns, and which order gives it
     * depends on the handedness — the coincidences have to follow this.
     */
    startOnLine1: boolean;
}

/** Where the corner sits, which way its two sides run, and the angle between them. */
interface CornerSides {
    p: XY;
    d1: XY;
    d2: XY;
    u1: XY;
    u2: XY;
    /** Between the two side directions, in [0, π]. */
    angle: number;
}

/** The corner's two sides, or an error when one of them is zero-length. */
function cornerSides(solver: SketchSolver, corner: SketchCorner): Result<CornerSides> {
    const p = toXY(solver.pointOf(corner.ref1));
    const d1 = toXY(solver.pointOf(corner.far1)).sub(p);
    const d2 = toXY(solver.pointOf(corner.far2)).sub(p);
    const u1 = d1.normalize();
    const u2 = d2.normalize();
    if (u1 === undefined || u2 === undefined)
        return Result.err(I18n.translate("error.sketch.cornerHasZeroLengthSide"));
    return Result.ok({ p, d1, d2, u1, u2, angle: Math.abs(u1.angleTo(u2)!) });
}

/**
 * Whether the two sides lie on one straight line. There is no corner to cut, and a
 * chamfer meeting one would only lay a redundant segment back over the geometry
 * already there, so both ops refuse rather than quietly re-cut it.
 */
function isCollinear(angle: number): boolean {
    return angle < Precision.Angle || Math.PI - angle < Precision.Angle;
}

/**
 * The fillet's center and tangent points, or an error when the corner is
 * degenerate (collinear sides) or the radius does not fit on both segments.
 */
function filletGeometry(solver: SketchSolver, corner: SketchCorner, radius: number): Result<FilletGeometry> {
    if (radius <= Precision.Distance)
        return Result.err(I18n.translate("error.sketch.filletRadiusMustPositive"));
    const sides = cornerSides(solver, corner);
    if (!sides.isOk) return Result.err(sides.error);
    const { p, d1, d2, u1, u2, angle } = sides.value;
    if (isCollinear(angle)) {
        return Result.err(I18n.translate("error.sketch.twoLinesAreCollinearThereNo"));
    }
    const half = angle / 2;
    const tangent = radius / Math.tan(half);
    if (tangent > d1.length() - Precision.Distance || tangent > d2.length() - Precision.Distance) {
        return Result.err(I18n.translate("error.sketch.filletRadiusTooLargeOneLines"));
    }
    const bisector = u1.add(u2).normalize();
    if (bisector === undefined) return Result.err(I18n.translate("error.sketch.cornerHasNoInterior"));

    const t1 = p.add(u1.multiply(tangent));
    const t2 = p.add(u2.multiply(tangent));
    const center = p.add(bisector.multiply(radius / Math.sin(half)));
    return Result.ok({
        center,
        t1,
        t2,
        // the center sits on the inward bisector, so the corner is straight back along it
        outward: bisector.reverse(),
        startOnLine1: minorSweepStartsAt(center, t1, t2),
    });
}

/**
 * Whether the counter-clockwise arc of the fillet runs T1 → T2. The swept angle is
 * π−θ, but `rawArcSweep` returns π+θ for one order, so the sign cannot pick it:
 * both normalized sweeps are compared and the smaller one — always the minor arc —
 * wins.
 */
function minorSweepStartsAt(center: XY, t1: XY, t2: XY): boolean {
    const swepT1First = arcAngles([center.x, center.y, t1.x, t1.y, t2.x, t2.y])[1];
    const sweepT2First = arcAngles([center.x, center.y, t2.x, t2.y, t1.x, t1.y])[1];
    return swepT1First <= sweepT2First;
}

function applyFillet(
    solver: SketchSolver,
    corner: SketchCorner,
    radius: number,
): Result<CornerLabel | undefined> {
    const geometry = filletGeometry(solver, corner, radius);
    if (!geometry.isOk) return Result.err(geometry.error);
    const { center, t1, t2, outward, startOnLine1 } = geometry.value;

    anchorVirtualCorner(solver, corner, toXY(solver.pointOf(corner.ref1)));
    for (const id of corner.jointIds) solver.removeConstraint(id);
    solver.setPointPosition(corner.ref1, t1.x, t1.y);
    solver.setPointPosition(corner.ref2, t2.x, t2.y);

    const start = startOnLine1 ? t1 : t2;
    const end = startOnLine1 ? t2 : t1;
    const arcId = solver.addArc(center.x, center.y, start.x, start.y, end.x, end.y);

    // the coincidences have to follow the arc's own start/end order
    const startRef: SketchPointRef = { entityId: arcId, pointIndex: startOnLine1 ? 1 : 2 };
    const endRef: SketchPointRef = { entityId: arcId, pointIndex: startOnLine1 ? 2 : 1 };
    solver.addConstraint({ kind: ConstraintKind.P2PCoincident, refs: [corner.ref1, startRef] });
    solver.addConstraint({ kind: ConstraintKind.P2PCoincident, refs: [corner.ref2, endRef] });

    for (const line of [corner.line1, corner.line2]) {
        const tangent = tangentConstraintFor("line", line, "arc", arcId);
        if (tangent === undefined) continue;
        solver.addConstraint({ kind: tangent.kind, refs: tangent.refs });
    }
    // driving dimension, so the fillet stays the size the user asked for
    const constraintId = solver.addConstraint({
        kind: ConstraintKind.Radius,
        refs: [centerRef(arcId)],
        datum: radius,
    });
    return Result.ok({ constraintId, offset: outward.multiply(radius) });
}

function applyChamfer(
    solver: SketchSolver,
    corner: SketchCorner,
    distance: number,
    ownPins: Set<number>,
): Result<CornerLabel | undefined> {
    if (distance <= Precision.Distance)
        return Result.err(I18n.translate("error.sketch.chamferDistanceMustPositive"));
    const sides = cornerSides(solver, corner);
    if (!sides.isOk) return Result.err(sides.error);
    const { p, d1, d2, u1, u2, angle } = sides.value;
    if (isCollinear(angle)) {
        return Result.err(I18n.translate("error.sketch.twoLinesAreCollinearThereNo2"));
    }
    if (distance > d1.length() - Precision.Distance || distance > d2.length() - Precision.Distance) {
        return Result.err(I18n.translate("error.sketch.chamferDistanceTooLargeOneLines"));
    }
    // measured before the trim moves the corner: the trimmed edges keep a length dim
    const kept = [d1.length() - distance, d2.length() - distance];
    const lines = [corner.line1, corner.line2];

    const q1 = p.add(u1.multiply(distance));
    const q2 = p.add(u2.multiply(distance));
    const virtual = anchorVirtualCorner(solver, corner, p, ownPins);
    for (const id of corner.jointIds) solver.removeConstraint(id);
    solver.setPointPosition(corner.ref1, q1.x, q1.y);
    solver.setPointPosition(corner.ref2, q2.x, q2.y);
    const chamferId = solver.addLine(q1.x, q1.y, q2.x, q2.y);

    solver.addConstraint({
        kind: ConstraintKind.P2PCoincident,
        refs: [corner.ref1, { entityId: chamferId, pointIndex: 0 }],
    });
    solver.addConstraint({
        kind: ConstraintKind.P2PCoincident,
        refs: [corner.ref2, { entityId: chamferId, pointIndex: 1 }],
    });
    if (virtual !== undefined) {
        // the sharp corner is still there to measure from, so the cut is the two setbacks
        // along the sides — the side dimensions keep reading to that corner and nothing
        // outside the cut moves
        for (const end of [corner.ref1, corner.ref2]) {
            solver.addConstraint({ kind: ConstraintKind.P2PDistance, refs: [virtual, end], datum: distance });
        }
        return Result.ok(undefined);
    }
    // the chamfer's own span, and the two trimmed lengths it cuts back. All three are
    // needed: the lengths alone leave the two cut ends free to pull apart, so the
    // corner opens up (measured: a sketch that starts at 4 DOF and comes back at 8,
    // with the chamfer stretching under a drag), while the span plus one length is
    // still loose.
    solver.addConstraint({
        kind: ConstraintKind.P2PDistance,
        refs: [
            { entityId: chamferId, pointIndex: 0 },
            { entityId: chamferId, pointIndex: 1 },
        ],
        datum: q1.distanceTo(q2),
    });
    for (let i = 0; i < lines.length; i++) {
        pinLength(solver, lines[i], kept[i], ownPins);
    }
    return Result.ok(undefined);
}

/**
 * Dimensions a line by its own two endpoints. When this batch already pinned it — the line
 * is a side of an earlier corner too — that pin is re-dimensioned to the length the trim
 * leaves: adding a second would be two constraints on one length and the solve would come
 * back conflicting.
 */
function pinLength(solver: SketchSolver, line: number, length: number, ownPins: Set<number>): void {
    const refs = lineRefs(line);
    const key = refs.map(pointRefKey).sort().join("|");
    const existing = solver
        .toData()
        .constraints.find(
            (c) =>
                ownPins.has(c.id) &&
                c.kind === ConstraintKind.P2PDistance &&
                c.refs.map(pointRefKey).sort().join("|") === key,
        );
    if (existing === undefined) {
        ownPins.add(solver.addConstraint({ kind: ConstraintKind.P2PDistance, refs, datum: length }));
        return;
    }
    solver.setDatumSource(existing.id, length);
}
