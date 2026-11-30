// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { type EvaluatedValue, LENGTH_UNITS, Plane, type Scope } from "@chili3d/core";
import {
    applyCornerOps,
    type CornerOptions,
    findCorners,
    type SketchCorner,
} from "../../src/sketch/cornerOps";
import {
    arcAngles,
    ConstraintKind,
    originRef,
    type SketchEntityData,
    type SketchPointRef,
} from "../../src/sketch/sketchModel";
import { SketchSolver } from "../../src/sketch/solver";
import "./setup";

const TOLERANCE = 1e-6;

const length = (value: number): EvaluatedValue => ({ value, unit: LENGTH_UNITS });
const scopeOf = (entries: Record<string, EvaluatedValue>): Scope => new Map(Object.entries(entries));

/** Horizontal (0,0)→(10,0) meeting vertical (0,0)→(0,y2) at the origin, joined by a coincidence. */
function rightAngleSolver(y2 = 10) {
    const solver = new SketchSolver(Plane.XY);
    const horizontal = solver.addLine(0, 0, 10, 0);
    const vertical = solver.addLine(0, 0, 0, y2);
    solver.addConstraint({
        kind: ConstraintKind.P2PCoincident,
        refs: [
            { entityId: horizontal, pointIndex: 0 },
            { entityId: vertical, pointIndex: 0 },
        ],
    });
    return { solver, horizontal, vertical };
}

/** A 10×10 rectangle of four lines, each pair of neighbours joined by a coincidence. */
function rectangleSolver() {
    const solver = new SketchSolver(Plane.XY);
    const bottom = solver.addLine(0, 0, 10, 0);
    const right = solver.addLine(10, 0, 10, 10);
    const top = solver.addLine(10, 10, 0, 10);
    const left = solver.addLine(0, 10, 0, 0);
    const corners: [number, number, number, number][] = [
        [bottom, 1, right, 0],
        [right, 1, top, 0],
        [top, 1, left, 0],
        [left, 1, bottom, 0],
    ];
    for (const [a, ai, b, bi] of corners) {
        solver.addConstraint({ kind: ConstraintKind.P2PCoincident, refs: [ref(a, ai), ref(b, bi)] });
    }
    return { solver, lines: [bottom, right, top, left] };
}

function cornerOf(solver: SketchSolver, line1: number, line2: number): SketchCorner {
    const found = findCorners(solver, [line1, line2], TOLERANCE);
    expect(found.isOk).toBe(true);
    expect(found.value.length).toBe(1);
    return found.value[0];
}

function arcEntity(solver: SketchSolver): SketchEntityData {
    const arcs = solver.entities().filter((e) => e.type === "arc");
    expect(arcs.length).toBe(1);
    return arcs[0];
}

function kindsOf(solver: SketchSolver, kind: ConstraintKind): number {
    return solver.toData().constraints.filter((c) => c.kind === kind).length;
}

const ref = (entityId: number, pointIndex: number): SketchPointRef => ({ entityId, pointIndex });

/** Distance from a point to the infinite line an entity's params describe. */
function distanceToLine(center: [number, number], params: number[]): number {
    const [x1, y1, x2, y2] = params;
    const dx = x2 - x1;
    const dy = y2 - y1;
    return Math.abs(dx * (center[1] - y1) - dy * (center[0] - x1)) / Math.hypot(dx, dy);
}

/** What a fillet must keep true: arc radius and tangency to both trimmed lines. */
function filletInvariants(solver: SketchSolver, line1: number, line2: number, arc: number) {
    const params = solver.entity(arc)!.params;
    const center: [number, number] = [params[0], params[1]];
    return {
        radius: Math.hypot(params[2] - params[0], params[3] - params[1]),
        toLine1: distanceToLine(center, solver.entity(line1)!.params),
        toLine2: distanceToLine(center, solver.entity(line2)!.params),
    };
}

describe("findCorners", () => {
    test("finds the shared endpoint and both far ends", () => {
        const { solver, horizontal, vertical } = rightAngleSolver();
        try {
            expect(cornerOf(solver, horizontal, vertical)).toEqual({
                line1: horizontal,
                line2: vertical,
                ref1: ref(horizontal, 0),
                ref2: ref(vertical, 0),
                far1: ref(horizontal, 1),
                far2: ref(vertical, 1),
                jointIds: [1],
            });
        } finally {
            solver.dispose();
        }
    });

    test("is empty for lines that share no endpoint", () => {
        const solver = new SketchSolver(Plane.XY);
        try {
            const a = solver.addLine(0, 0, 10, 0);
            const b = solver.addLine(0, 5, 10, 5);
            const found = findCorners(solver, [a, b], TOLERANCE);
            expect(found.isOk).toBe(true);
            expect(found.value).toEqual([]);
        } finally {
            solver.dispose();
        }
    });

    test("falls back to geometry when the lines were never constrained together", () => {
        const solver = new SketchSolver(Plane.XY);
        try {
            const a = solver.addLine(0, 0, 10, 0);
            const b = solver.addLine(0, 0, 0, 10);
            const found = findCorners(solver, [a, b], TOLERANCE);
            expect(found.isOk).toBe(true);
            expect(found.value.length).toBe(1);
            expect(found.value[0].jointIds).toEqual([]);
        } finally {
            solver.dispose();
        }
    });

    test("refuses a corner that joins a third entity", () => {
        const { solver, horizontal, vertical } = rightAngleSolver();
        try {
            const third = solver.addLine(0, 0, -5, -5);
            solver.addConstraint({
                kind: ConstraintKind.P2PCoincident,
                refs: [ref(horizontal, 0), ref(third, 0)],
            });
            const found = findCorners(solver, [horizontal, vertical], TOLERANCE);
            expect(found.isOk).toBe(false);
        } finally {
            solver.dispose();
        }
    });

    // The same junction, but on the corner's *other* endpoint and with nothing holding
    // the two lines together: the corner comes from the geometry, so the two refs are in
    // separate coincident groups and the trim would drag the third line along.
    test("refuses a positional corner whose other endpoint joins a third entity", () => {
        const solver = new SketchSolver(Plane.XY);
        try {
            const a = solver.addLine(0, 0, 10, 0);
            const b = solver.addLine(0, 0, 0, 10);
            const third = solver.addLine(0, 0, -5, -5);
            solver.addConstraint({
                kind: ConstraintKind.P2PCoincident,
                refs: [ref(b, 0), ref(third, 0)],
            });
            const found = findCorners(solver, [a, b], TOLERANCE);
            expect(found.isOk).toBe(false);
        } finally {
            solver.dispose();
        }
    });
});

describe("applyCornerOps fillet", () => {
    test("rounds the corner: tangent arc, trimmed lines and the driving constraints", () => {
        const { solver, horizontal, vertical } = rightAngleSolver();
        try {
            const result = applyCornerOps(solver, [cornerOf(solver, horizontal, vertical)], {
                method: "fillet",
                radius: 2,
            });
            expect(result.isOk).toBe(true);

            const arc = arcEntity(solver);
            // right angle, r = 2: center (2,2), tangent points (2,0) and (0,2)
            expect(arc.params[0]).toBeCloseTo(2, 6);
            expect(arc.params[1]).toBeCloseTo(2, 6);
            const radius = Math.hypot(arc.params[2] - arc.params[0], arc.params[3] - arc.params[1]);
            expect(radius).toBeCloseTo(2, 6);

            // both lines are cut back to their tangent points
            expect(solver.entity(horizontal)!.params[0]).toBeCloseTo(2, 6);
            expect(solver.entity(horizontal)!.params[1]).toBeCloseTo(0, 6);
            expect(solver.entity(vertical)!.params[0]).toBeCloseTo(0, 6);
            expect(solver.entity(vertical)!.params[1]).toBeCloseTo(2, 6);

            expect(kindsOf(solver, ConstraintKind.P2PCoincident)).toBe(2);
            expect(kindsOf(solver, ConstraintKind.TangentLineArc)).toBe(2);
            expect(kindsOf(solver, ConstraintKind.Radius)).toBe(1);
            expect(kindsOf(solver, ConstraintKind.PointOnArc)).toBe(1);
        } finally {
            solver.dispose();
        }
    });

    test.each([
        { name: "the second side turns counter-clockwise", y2: 10 },
        { name: "the second side turns clockwise", y2: -10 },
    ])("$name — the arc is the minor sweep π−θ", ({ y2 }) => {
        const { solver, horizontal, vertical } = rightAngleSolver(y2);
        try {
            const result = applyCornerOps(solver, [cornerOf(solver, horizontal, vertical)], {
                method: "fillet",
                radius: 2,
            });
            expect(result.isOk).toBe(true);

            const [cx, cy, sx, sy, ex, ey] = arcEntity(solver).params;
            const [, sweep] = arcAngles([cx, cy, sx, sy, ex, ey]);
            // θ = 90°, so the fillet arc sweeps π−θ = π/2, never π+θ
            expect(sweep).toBeCloseTo(Math.PI / 2, 6);
        } finally {
            solver.dispose();
        }
    });

    // The fillet's constraint set is DOF-neutral: two corner endpoints are freed and
    // six arc params + eight equations arrive in their place, so a filleted corner
    // must read the same six DOF the bare corner did — with no constraint flagged as
    // redundant. Both used to fail here: at the exactly-solved tangent configuration
    // the whole fillet came back redundant with the DOF over-counted by two, and only
    // cleared once the geometry was dragged (the singular-point recheck in garlic's
    // `diagnose` is what fixed it; see its `tests/fillet_redundant.rs`).
    test("flags nothing, and reads the same DOF as the bare corner", () => {
        const { solver, horizontal, vertical } = rightAngleSolver();
        try {
            solver.solve(true);
            const bare = solver.diagnose().dofs;

            expect(
                applyCornerOps(solver, [cornerOf(solver, horizontal, vertical)], {
                    method: "fillet",
                    radius: 2,
                }).isOk,
            ).toBe(true);
            solver.solve(true);

            // Nothing about a freshly built fillet is redundant: at the exactly-solved
            // tangent configuration garlic used to flag every one of its constraints
            // (and only dragging the geometry cleared them), which is what put the amber
            // "redundant" badges on a brand-new fillet. The DOF is the same six the bare
            // corner has — a fillet swaps the corner joint for the arc without changing
            // how freely the sketch can move.
            const diagnostics = solver.diagnose();
            expect(diagnostics.redundant).toEqual([]);
            expect(diagnostics.conflicting).toEqual([]);
            expect(diagnostics.dofs).toBe(bare);
        } finally {
            solver.dispose();
        }
    });

    // The colouring side of the same story. `fullyConstrainedEntities` reads garlic's
    // per-column verdicts (`free_param_ids`) — a separate pass from the redundancy list
    // above, and the one that has to decide a column is pinned at a point where the
    // tangency rows are singular. An exactly-determined filleted corner is where that
    // verdict is hardest, so it is worth pinning: the arc's params are answered by the
    // tangencies and the fillet's coincidences, nothing else.
    test("every entity of a pinned fillet reads as fully constrained", () => {
        const solver = new SketchSolver(Plane.XY);
        const pin = (entityId: number, pointIndex: number) => {
            const [x, y] = solver.pointOf(ref(entityId, pointIndex));
            solver.addConstraint({
                kind: ConstraintKind.Fix,
                refs: [ref(entityId, pointIndex)],
                datums: [x, y],
            });
        };
        try {
            const a = solver.addLine(0, 0, 10, 0);
            const b = solver.addLine(10, 0, 10, 10);
            solver.addConstraint({ kind: ConstraintKind.P2PCoincident, refs: [ref(a, 1), ref(b, 0)] });
            solver.addConstraint({ kind: ConstraintKind.Horizontal, refs: [ref(a, 0), ref(a, 1)] });
            solver.addConstraint({ kind: ConstraintKind.Vertical, refs: [ref(b, 0), ref(b, 1)] });
            solver.solve(true);

            expect(
                applyCornerOps(solver, [cornerOf(solver, a, b)], { method: "fillet", radius: 2 }).isOk,
            ).toBe(true);
            solver.solve(true);

            // Pin the filleted corner exactly — pinning comes after the trim, since a
            // length dimension on a corner edge is what `confirmCorner` refuses to cut
            // through. Each line takes its far end, its direction and its length; the ARC
            // is deliberately left to the two tangencies and the two coincidences the
            // fillet wrote, which is the configuration whose columns the singular-point
            // recheck has to get right — a Fix on the arc would answer for them instead.
            pin(a, 0);
            pin(b, 1);
            for (const line of [a, b]) {
                const [x1, y1, x2, y2] = solver.entity(line)!.params;
                solver.addConstraint({
                    kind: ConstraintKind.P2PDistance,
                    refs: [ref(line, 0), ref(line, 1)],
                    datum: Math.hypot(x2 - x1, y2 - y1),
                });
            }
            solver.solve(true);

            const ids = solver.entities().map((entity) => entity.id);
            const pinned = solver.fullyConstrainedEntities();
            // Two trimmed lines and the arc — a fillet adds entities without freeing any.
            expect(ids).toHaveLength(3);
            expect(solver.diagnose().dofs).toBe(0);
            expect(ids.filter((id) => !pinned.has(id))).toEqual([]);
        } finally {
            solver.dispose();
        }
    });

    // Rigidity is asserted through the geometry as well: the invariants must survive an
    // arbitrary perturbation, which is the property the DOF count is meant to capture.
    test("stays tangent and keeps its radius when the geometry is perturbed", () => {
        const { solver, horizontal, vertical } = rightAngleSolver();
        try {
            expect(
                applyCornerOps(solver, [cornerOf(solver, horizontal, vertical)], {
                    method: "fillet",
                    radius: 2,
                }).isOk,
            ).toBe(true);
            solver.solve(true);

            // throw the centre far off and let the solver put it back
            const arc = arcEntity(solver);
            solver.setPointPosition(ref(arc.id, 0), 7, 9);
            expect(["Ok", "OkUnderconstrained"]).toContain(solver.solve(true).result);

            const invariants = filletInvariants(solver, horizontal, vertical, arc.id);
            expect(invariants.radius).toBeCloseTo(2, 6);
            expect(invariants.toLine1).toBeCloseTo(2, 6);
            expect(invariants.toLine2).toBeCloseTo(2, 6);
        } finally {
            solver.dispose();
        }
    });

    test("follows its radius dimension when it is edited", () => {
        const { solver, horizontal, vertical } = rightAngleSolver();
        try {
            expect(
                applyCornerOps(solver, [cornerOf(solver, horizontal, vertical)], {
                    method: "fillet",
                    radius: 2,
                }).isOk,
            ).toBe(true);
            const radiusConstraint = solver
                .toData()
                .constraints.find((c) => c.kind === ConstraintKind.Radius)!;
            solver.setDatum(radiusConstraint.id, 3);
            expect(["Ok", "OkUnderconstrained"]).toContain(solver.solve(true).result);

            const arc = arcEntity(solver);
            const invariants = filletInvariants(solver, horizontal, vertical, arc.id);
            expect(invariants.radius).toBeCloseTo(3, 6);
            expect(invariants.toLine1).toBeCloseTo(3, 6);
            expect(invariants.toLine2).toBeCloseTo(3, 6);
        } finally {
            solver.dispose();
        }
    });

    test("rounds every corner of a rectangle in one batch", () => {
        const { solver, lines } = rectangleSolver();
        try {
            const found = findCorners(solver, lines, TOLERANCE);
            expect(found.isOk).toBe(true);
            expect(found.value.length).toBe(4);

            const result = applyCornerOps(solver, found.value, { method: "fillet", radius: 1 });
            expect(result.isOk).toBe(true);
            expect(solver.entities().filter((e) => e.type === "arc").length).toBe(4);
            expect(kindsOf(solver, ConstraintKind.Radius)).toBe(4);
            expect(solver.solve(true).result).not.toBe("Conflicting");
            expect(solver.diagnose().conflicting).toEqual([]);
        } finally {
            solver.dispose();
        }
    });

    // A filleted corner leaves a `TangentLineArc` on each of its two lines, and that
    // row's line endpoints include the *far* corner of each — precisely the point a
    // later fillet trims. The pre-flight used to refuse it, so a profile could only be
    // rounded one pass at a time (round two corners, end the command, round a third →
    // "the corner carries a TangentLineArc constraint that the trim would break").
    // Tangency measures the distance to the line's infinite extent, which cutting the
    // line short along itself leaves alone.
    test("rounds a rectangle over two passes, keeping the first arcs tangent", () => {
        const { solver, lines } = rectangleSolver();
        try {
            const first = findCorners(solver, lines.slice(0, 3), TOLERANCE);
            expect(first.isOk).toBe(true);
            expect(first.value.length).toBe(2);
            expect(applyCornerOps(solver, first.value, { method: "fillet", radius: 1 }).isOk).toBe(true);
            solver.solve(true);

            const second = findCorners(solver, lines.slice(2), TOLERANCE);
            expect(second.isOk).toBe(true);
            expect(second.value.length).toBe(1);
            expect(applyCornerOps(solver, second.value, { method: "fillet", radius: 1 }).isOk).toBe(true);
            solver.solve(true);

            const arcs = solver.entities().filter((e) => e.type === "arc");
            expect(arcs.length).toBe(3);
            for (const arc of arcs) {
                const center: [number, number] = [arc.params[0], arc.params[1]];
                const radius = Math.hypot(arc.params[2] - center[0], arc.params[3] - center[1]);
                expect(radius).toBeCloseTo(1, 6);
                // still tangent to exactly two of the four edges, the later trim included
                const tangent = lines.filter(
                    (id) => Math.abs(distanceToLine(center, solver.entity(id)!.params) - 1) < 1e-6,
                );
                expect(tangent.length).toBe(2);
            }
            expect(solver.diagnose().conflicting).toEqual([]);
        } finally {
            solver.dispose();
        }
    });

    test("rejects a radius that does not fit and leaves the sketch untouched", () => {
        const { solver, horizontal, vertical } = rightAngleSolver();
        try {
            const corner = cornerOf(solver, horizontal, vertical);
            const before = JSON.stringify(solver.toData());
            const result = applyCornerOps(solver, [corner], { method: "fillet", radius: 20 });
            expect(result.isOk).toBe(false);
            expect(JSON.stringify(solver.toData())).toBe(before);
        } finally {
            solver.dispose();
        }
    });

    test("accepts a corner that carries a side dimension, which moves to the sharp corner", () => {
        const { solver, horizontal, vertical } = rightAngleSolver();
        try {
            const dim = solver.addConstraint({
                kind: ConstraintKind.P2PDistance,
                refs: [ref(horizontal, 0), ref(horizontal, 1)],
                datum: 10,
            });
            const found = findCorners(solver, [horizontal, vertical], TOLERANCE);
            expect(found.isOk).toBe(true);
            expect(applyCornerOps(solver, found.value, { method: "fillet", radius: 2 }).isOk).toBe(true);
            const point = solver.entities().find((e) => e.type === "point")!;
            const moved = solver.toData().constraints.find((c) => c.id === dim)!;
            expect(moved.refs).toEqual([ref(point.id, 0), ref(horizontal, 1)]);
            expect(moved.datum).toBe(10);
        } finally {
            solver.dispose();
        }
    });
});

describe("applyCornerOps chamfer", () => {
    test("cuts the corner: connecting line, trimmed edges and the driving lengths", () => {
        const { solver, horizontal, vertical } = rightAngleSolver();
        try {
            const result = applyCornerOps(solver, [cornerOf(solver, horizontal, vertical)], {
                method: "chamfer",
                distance: 3,
            });
            expect(result.isOk).toBe(true);

            const lines = solver.entities().filter((e) => e.type === "line");
            expect(lines.length).toBe(3);
            const chamfer = lines.find((e) => e.id !== horizontal && e.id !== vertical)!;
            // (3,0) → (0,3)
            expect(chamfer.params[0]).toBeCloseTo(3, 6);
            expect(chamfer.params[1]).toBeCloseTo(0, 6);
            expect(chamfer.params[2]).toBeCloseTo(0, 6);
            expect(chamfer.params[3]).toBeCloseTo(3, 6);

            // the trimmed edges keep their new lengths as driving dimensions
            expect(solver.entity(horizontal)!.params[0]).toBeCloseTo(3, 6);
            expect(solver.entity(vertical)!.params[1]).toBeCloseTo(3, 6);
            // two trimmed lengths and the chamfer's own span, which is the one that
            // stops the two cut ends from pulling apart
            expect(kindsOf(solver, ConstraintKind.P2PDistance)).toBe(3);
            expect(kindsOf(solver, ConstraintKind.P2PCoincident)).toBe(2);
            expect(solver.diagnose().conflicting).toEqual([]);
        } finally {
            solver.dispose();
        }
    });

    // The same cross-pass case as the fillet above, one step further along: a chamfer
    // leaves a length dimension on each edge it cuts, and the second pass finds it on the
    // corner it trims. It moves to that corner's virtual sharp point, where it still reads
    // the length it was given, so the trimmed lengths must come out right across the passes.
    test("chamfers a rectangle over two passes, re-dimensioning the shared edges", () => {
        const { solver, lines } = rectangleSolver();
        try {
            const first = findCorners(solver, lines.slice(0, 3), TOLERANCE);
            expect(first.isOk).toBe(true);
            expect(applyCornerOps(solver, first.value, { method: "chamfer", distance: 1 }).isOk).toBe(true);
            solver.solve(true);

            const second = findCorners(solver, lines.slice(2), TOLERANCE);
            expect(second.isOk).toBe(true);
            expect(applyCornerOps(solver, second.value, { method: "chamfer", distance: 1 }).isOk).toBe(true);
            solver.solve(true);

            const spanOf = (id: number) => {
                const p = solver.entity(id)!.params;
                return Math.hypot(p[2] - p[0], p[3] - p[1]);
            };
            // bottom and left meet one cut (10−1), right and top meet two (10−2)
            expect(spanOf(lines[0])).toBeCloseTo(9, 6);
            expect(spanOf(lines[1])).toBeCloseTo(8, 6);
            expect(spanOf(lines[2])).toBeCloseTo(8, 6);
            expect(spanOf(lines[3])).toBeCloseTo(9, 6);
            // four edges + three cuts, each with exactly one dimension
            expect(solver.entities().filter((e) => e.type === "line").length).toBe(7);
            expect(kindsOf(solver, ConstraintKind.P2PDistance)).toBe(7);
            expect(solver.diagnose().conflicting).toEqual([]);
        } finally {
            solver.dispose();
        }
    });

    // Every line of a rectangle belongs to two corners, so a batch trims each of them
    // from both ends and the second corner has to re-dimension the length the first
    // one pinned. Rejecting that repeat instead rolled the whole batch back — a
    // fillet-and-four-corners sketch looked fine while the chamfer silently did nothing.
    test("cuts every corner of a rectangle in one batch", () => {
        const { solver, lines } = rectangleSolver();
        try {
            const found = findCorners(solver, lines, TOLERANCE);
            expect(found.isOk).toBe(true);
            expect(found.value.length).toBe(4);

            const result = applyCornerOps(solver, found.value, { method: "chamfer", distance: 2 });
            expect(result.isOk).toBe(true);

            // four originals plus four chamfer lines: one length dim per original
            // (shared lines are re-dimensioned, not doubled) and one span per chamfer
            const all = solver.entities().filter((e) => e.type === "line");
            expect(all.length).toBe(8);
            expect(kindsOf(solver, ConstraintKind.P2PDistance)).toBe(8);
            expect(kindsOf(solver, ConstraintKind.P2PCoincident)).toBe(8);
            for (const line of lines) {
                const params = solver.entity(line)!.params;
                expect(Math.hypot(params[2] - params[0], params[3] - params[1])).toBeCloseTo(6, 6);
            }
            for (const line of all.filter((e) => !lines.includes(e.id))) {
                const params = line.params;
                expect(Math.hypot(params[2] - params[0], params[3] - params[1])).toBeCloseTo(
                    2 * Math.SQRT2,
                    6,
                );
            }
            expect(solver.solve(true).result).not.toBe("Conflicting");
            expect(solver.diagnose().conflicting).toEqual([]);
        } finally {
            solver.dispose();
        }
    });

    test("holds its shape when the cuts are pushed around", () => {
        const { solver, lines } = rectangleSolver();
        try {
            const found = findCorners(solver, lines, TOLERANCE);
            expect(applyCornerOps(solver, found.value, { method: "chamfer", distance: 2 }).isOk).toBe(true);
            solver.solve(true);
            const cuts = solver.entities().filter((e) => e.type === "line" && !lines.includes(e.id));
            const spanOf = (id: number) => {
                const p = solver.entity(id)!.params;
                return Math.hypot(p[2] - p[0], p[3] - p[1]);
            };

            // shove one cut end off its corner and let the solver put it back: with the
            // spans pinned every cut must come back to its chamfer length, and the
            // trimmed edges to theirs
            const first = cuts[0].id;
            solver.setPointPosition(
                ref(first, 0),
                solver.entity(first)!.params[0] + 3,
                solver.entity(first)!.params[1] + 3,
            );
            expect(["Ok", "OkUnderconstrained"]).toContain(solver.solve(true).result);
            for (const cut of cuts) expect(spanOf(cut.id)).toBeCloseTo(2 * Math.SQRT2, 6);
            for (const line of lines) expect(spanOf(line)).toBeCloseTo(6, 6);
        } finally {
            solver.dispose();
        }
    });

    test("rejects a distance that does not fit and leaves the sketch untouched", () => {
        const { solver, horizontal, vertical } = rightAngleSolver();
        try {
            const before = JSON.stringify(solver.toData());
            const result = applyCornerOps(solver, [cornerOf(solver, horizontal, vertical)], {
                method: "chamfer",
                distance: 30,
            });
            expect(result.isOk).toBe(false);
            expect(JSON.stringify(solver.toData())).toBe(before);
        } finally {
            solver.dispose();
        }
    });

    // Two collinear lines meet at 180°, which reads as a corner only because they share
    // an endpoint. Cutting it would lay the connecting segment back along the geometry
    // already there — a fillet refuses this, and a chamfer must too.
    test("rejects two collinear lines and leaves the sketch untouched", () => {
        const solver = new SketchSolver(Plane.XY);
        try {
            const a = solver.addLine(0, 0, 10, 0);
            const b = solver.addLine(0, 0, -10, 0);
            const before = JSON.stringify(solver.toData());
            const result = applyCornerOps(solver, [cornerOf(solver, a, b)], {
                method: "chamfer",
                distance: 2,
            });
            expect(result.isOk).toBe(false);
            expect(JSON.stringify(solver.toData())).toBe(before);
        } finally {
            solver.dispose();
        }
    });

    // A chamfer used to re-dimension the edge it trims, overwriting the user's formula with a
    // plain number, so it refused one. The formula now moves to the sharp corner untouched.
    test("keeps an edge length written as an expression, measured to the sharp corner", () => {
        const solver = new SketchSolver(Plane.XY, undefined, scopeOf({ w: length(20) }));
        try {
            const horizontal = solver.addLine(0, 0, 10, 0);
            const vertical = solver.addLine(0, 0, 0, 10);
            const dim = solver.addConstraint({
                kind: ConstraintKind.P2PDistance,
                refs: [ref(horizontal, 0), ref(horizontal, 1)],
                datum: 10,
            });
            expect(solver.setDatumSource(dim, "w / 2").isOk).toBe(true);

            const found = findCorners(solver, [horizontal, vertical], TOLERANCE);
            expect(found.isOk).toBe(true);
            expect(applyCornerOps(solver, found.value, { method: "chamfer", distance: 2 }).isOk).toBe(true);
            expect(["Ok", "OkUnderconstrained"]).toContain(solver.solve(true).result);
            // the formula is untouched, not replaced by the 8 the cut leaves
            expect(solver.toData().constraints.find((c) => c.id === dim)?.datum).toBe("w / 2");
            // and it still reads 10 to the sharp corner: the far end stays where it was
            expect(solver.entity(horizontal)!.params[2]).toBeCloseTo(10, 6);
            expect(solver.entity(horizontal)!.params[0]).toBeCloseTo(2, 6);
        } finally {
            solver.dispose();
        }
    });
});

/**
 * A rectangle dimensioned the way both the draw command and the Dimension tool dimension one:
 * the width and the height as the gap between each pair of opposite edges, read as a
 * point-to-line distance because garlic has no line-to-line one (`buildLineGap` in
 * `dimensionInference`). In a rectangle every endpoint is a corner, so both anchors are corner
 * points — which is why a fillet used to be refused outright.
 */
function dimensionedRectangleSolver() {
    const { solver, lines } = rectangleSolver();
    const [bottom, right, top, left] = lines;
    for (const [from, across] of [
        [left, right],
        [top, bottom],
    ]) {
        solver.addConstraint({
            kind: ConstraintKind.P2LDistance,
            refs: [ref(from, 0), ref(across, 0), ref(across, 1)],
        });
    }
    return { solver, lines };
}

/** The perpendicular gap from one edge's start across to another edge. */
function gapAcross(solver: SketchSolver, fromId: number, acrossId: number): number {
    return distanceToLine(solver.pointOf(ref(fromId, 0)), solver.entity(acrossId)!.params);
}

/** A trim of either kind, at the smallest size the 10×10 rectangle can take four of. */
function smallTrim(method: "fillet" | "chamfer"): CornerOptions {
    return method === "fillet" ? { method, radius: 1 } : { method, distance: 1 };
}

describe("a rectangle carrying the gaps between its edges", () => {
    test.each(["fillet", "chamfer"] as const)("is trimmed at every corner (%s)", (method) => {
        const { solver, lines } = dimensionedRectangleSolver();
        try {
            const found = findCorners(solver, lines, TOLERANCE);
            expect(found.isOk).toBe(true);
            expect(found.value.length).toBe(4);
            expect(applyCornerOps(solver, found.value, smallTrim(method)).isOk).toBe(true);

            expect(solver.solve(true).result).not.toBe("Conflicting");
            expect(solver.diagnose().conflicting).toEqual([]);
            expect(solver.diagnose().redundant).toEqual([]);
        } finally {
            solver.dispose();
        }
    });

    test("keeps both gaps, because the trim slides each endpoint along its own edge", () => {
        const { solver, lines } = dimensionedRectangleSolver();
        const [bottom, right, top, left] = lines;
        try {
            const found = findCorners(solver, lines, TOLERANCE);
            expect(found.isOk).toBe(true);
            expect(applyCornerOps(solver, found.value, smallTrim("fillet")).isOk).toBe(true);
            solver.solve(true);

            // rounding every corner of the 10×10 rectangle moved both anchors up their own
            // edges, and the gaps across are the same from anywhere along either one
            expect(gapAcross(solver, left, right)).toBeCloseTo(10, 6);
            expect(gapAcross(solver, top, bottom)).toBeCloseTo(10, 6);
        } finally {
            solver.dispose();
        }
    });

    // The allowance is the parallelism, not the kind: sliding a point along its own edge does
    // bring it nearer a line that does not run alongside that edge — so that one is about the
    // corner point and moves to the virtual sharp corner instead.
    test("moves a point-to-line distance to a line that is not parallel onto the sharp corner", () => {
        const { solver, lines } = rectangleSolver();
        const [bottom, , top, left] = lines;
        try {
            solver.addConstraint({
                kind: ConstraintKind.P2LDistance,
                refs: [ref(left, 0), ref(bottom, 0), ref(bottom, 1)],
            });

            const found = findCorners(solver, [left, top], TOLERANCE);
            expect(found.isOk).toBe(true);
            expect(applyCornerOps(solver, found.value, { method: "fillet", radius: 1 }).isOk).toBe(true);
            const point = solver.entities().find((e) => e.type === "point")!;
            const moved = solver.toData().constraints.find((c) => c.kind === ConstraintKind.P2LDistance)!;
            expect(moved.refs[0]).toEqual(ref(point.id, 0));
            expect(solver.diagnose().conflicting).toEqual([]);
        } finally {
            solver.dispose();
        }
    });
});

/**
 * The profile of the user report: an 80×50 rectangle drawn from the origin — its lower-left
 * corner coincident with the sketch origin, every edge horizontal or vertical — optionally
 * carrying the length of its left side (50) and of its bottom (80) as dimensions on the
 * edges' own endpoints.
 */
function originProfile(options: { leftLength?: boolean; bottomLength?: boolean; axes?: boolean } = {}) {
    const solver = new SketchSolver(Plane.XY);
    const bottom = solver.addLine(0, 0, 80, 0);
    const right = solver.addLine(80, 0, 80, 50);
    const top = solver.addLine(80, 50, 0, 50);
    const left = solver.addLine(0, 50, 0, 0);
    const joints: [number, number, number, number][] = [
        [bottom, 1, right, 0],
        [right, 1, top, 0],
        [top, 1, left, 0],
        [left, 1, bottom, 0],
    ];
    for (const [a, ai, b, bi] of joints) {
        solver.addConstraint({ kind: ConstraintKind.P2PCoincident, refs: [ref(a, ai), ref(b, bi)] });
    }
    if (options.axes !== false) {
        for (const line of [bottom, top]) {
            solver.addConstraint({ kind: ConstraintKind.Horizontal, refs: [ref(line, 0), ref(line, 1)] });
        }
        for (const line of [left, right]) {
            solver.addConstraint({ kind: ConstraintKind.Vertical, refs: [ref(line, 0), ref(line, 1)] });
        }
    }
    const origin = solver.addConstraint({
        kind: ConstraintKind.P2PCoincident,
        refs: [ref(bottom, 0), originRef()],
    });
    const dims: { left?: number; bottom?: number } = {};
    if (options.leftLength === true) {
        dims.left = solver.addConstraint({
            kind: ConstraintKind.P2PDistance,
            refs: [ref(left, 0), ref(left, 1)],
            datum: 50,
        });
    }
    if (options.bottomLength === true) {
        dims.bottom = solver.addConstraint({
            kind: ConstraintKind.P2PDistance,
            refs: [ref(bottom, 0), ref(bottom, 1)],
            datum: 80,
        });
    }
    expect(["Ok", "OkUnderconstrained"]).toContain(solver.solve(true).result);
    return { solver, bottom, right, top, left, origin, dims };
}

/** Every line endpoint but the two the corner op trims, keyed by ref. */
function untrimmedVertices(
    solver: SketchSolver,
    trimmed: readonly SketchPointRef[],
): Map<string, [number, number]> {
    const skip = new Set(trimmed.map((r) => `${r.entityId}:${r.pointIndex}`));
    const vertices = new Map<string, [number, number]>();
    for (const line of solver.entities().filter((e) => e.type === "line")) {
        for (const index of [0, 1]) {
            const key = `${line.id}:${index}`;
            if (!skip.has(key)) vertices.set(key, solver.pointOf(ref(line.id, index)));
        }
    }
    return vertices;
}

function expectSameVertices(after: Map<string, [number, number]>, before: Map<string, [number, number]>) {
    for (const [key, [u, v]] of before) {
        const moved = after.get(key);
        expect(moved).toBeDefined();
        expect(Math.hypot(moved![0] - u, moved![1] - v)).toBeLessThan(1e-6);
    }
}

function spanOf(solver: SketchSolver, a: SketchPointRef, b: SketchPointRef): number {
    const [p, q] = [solver.pointOf(a), solver.pointOf(b)];
    return Math.hypot(q[0] - p[0], q[1] - p[1]);
}

function virtualCorner(solver: SketchSolver): SketchEntityData {
    const points = solver.entities().filter((e) => e.type === "point");
    expect(points.length).toBe(1);
    expect(points[0].construction).toBe(true);
    return points[0];
}

/** The fillet arc sits inside the corner: tangent to both sides, its centre on the profile's side of both. */
function expectFilletInside(solver: SketchSolver, bottom: number, left: number, radius: number) {
    const arc = arcEntity(solver);
    const invariants = filletInvariants(solver, bottom, left, arc.id);
    expect(invariants.radius).toBeCloseTo(radius, 6);
    expect(invariants.toLine1).toBeCloseTo(radius, 6);
    expect(invariants.toLine2).toBeCloseTo(radius, 6);
    expect(arc.params[0]).toBeCloseTo(radius, 6);
    expect(arc.params[1]).toBeCloseTo(radius, 6);
}

const trimAt = (method: "fillet" | "chamfer", size: number): CornerOptions =>
    method === "fillet" ? { method, radius: size } : { method, distance: size };

describe("the virtual sharp corner", () => {
    // The user report: a fillet R10 on the corner drawn at the origin moved the rest of the
    // profile by the radius, because the coincidence with the origin stayed on the trimmed
    // endpoint and the solve dragged it — and the whole side with it — back onto the origin.
    test.each([
        "fillet",
        "chamfer",
    ] as const)("a %s on the corner at the origin moves nothing outside the corner", (method) => {
        const { solver, bottom, left, origin, dims } = originProfile({ leftLength: true });
        try {
            const corner = cornerOf(solver, bottom, left);
            const before = untrimmedVertices(solver, [corner.ref1, corner.ref2]);
            const dofs = solver.diagnose().dofs;

            expect(applyCornerOps(solver, [corner], trimAt(method, 10)).isOk).toBe(true);
            expect(["Ok", "OkUnderconstrained"]).toContain(solver.solve(true).result);

            expectSameVertices(untrimmedVertices(solver, [corner.ref1, corner.ref2]), before);
            // the trimmed ends slid 10 along their own sides, away from the origin
            expect(solver.pointOf(ref(bottom, 0))[0]).toBeCloseTo(10, 6);
            expect(solver.pointOf(ref(bottom, 0))[1]).toBeCloseTo(0, 6);
            expect(solver.pointOf(ref(left, 1))[0]).toBeCloseTo(0, 6);
            expect(solver.pointOf(ref(left, 1))[1]).toBeCloseTo(10, 6);
            if (method === "fillet") expectFilletInside(solver, bottom, left, 10);

            // the origin and the 50 now hold the virtual corner, which sits on the origin
            const point = virtualCorner(solver);
            const constraints = solver.toData().constraints;
            expect(constraints.find((c) => c.id === origin)!.refs).toEqual([ref(point.id, 0), originRef()]);
            const length = constraints.find((c) => c.id === dims.left)!;
            expect(length.refs).toEqual([ref(left, 0), ref(point.id, 0)]);
            expect(length.datum).toBe(50);
            expect(spanOf(solver, ref(left, 0), ref(point.id, 0))).toBeCloseTo(50, 6);
            expect(solver.pointOf(ref(point.id, 0))[0]).toBeCloseTo(0, 6);
            expect(solver.pointOf(ref(point.id, 0))[1]).toBeCloseTo(0, 6);

            expect(solver.diagnose().conflicting).toEqual([]);
            expect(solver.diagnose().redundant).toEqual([]);
            // the virtual corner brings its own two degrees of freedom and takes them back
            expect(solver.diagnose().dofs).toBe(dofs);
        } finally {
            solver.dispose();
        }
    });

    test("a corner nothing pins gets no virtual corner — the trim works as before", () => {
        const { solver, lines } = rectangleSolver();
        try {
            const found = findCorners(solver, lines.slice(0, 2), TOLERANCE);
            expect(applyCornerOps(solver, found.value, { method: "fillet", radius: 2 }).isOk).toBe(true);
            expect(solver.entities().filter((e) => e.type === "point")).toEqual([]);
            expect(kindsOf(solver, ConstraintKind.PointOnLine)).toBe(0);
        } finally {
            solver.dispose();
        }
    });

    test.each([
        "fillet",
        "chamfer",
    ] as const)("a corner coincident with the origin alone keeps the free profile where it was (%s)", (method) => {
        const { solver, bottom, left } = originProfile({ axes: false });
        try {
            const corner = cornerOf(solver, bottom, left);
            const before = untrimmedVertices(solver, [corner.ref1, corner.ref2]);
            expect(applyCornerOps(solver, [corner], trimAt(method, 10)).isOk).toBe(true);
            expect(["Ok", "OkUnderconstrained"]).toContain(solver.solve(true).result);

            expectSameVertices(untrimmedVertices(solver, [corner.ref1, corner.ref2]), before);
            const point = virtualCorner(solver);
            expect(solver.pointOf(ref(point.id, 0))[0]).toBeCloseTo(0, 6);
            expect(solver.pointOf(ref(point.id, 0))[1]).toBeCloseTo(0, 6);
            expect(solver.diagnose().conflicting).toEqual([]);
        } finally {
            solver.dispose();
        }
    });

    test.each([
        "fillet",
        "chamfer",
    ] as const)("both side lengths keep reading to the sharp corner (%s)", (method) => {
        const { solver, bottom, left, dims } = originProfile({ leftLength: true, bottomLength: true });
        try {
            const corner = cornerOf(solver, bottom, left);
            const before = untrimmedVertices(solver, [corner.ref1, corner.ref2]);
            expect(applyCornerOps(solver, [corner], trimAt(method, 10)).isOk).toBe(true);
            expect(["Ok", "OkUnderconstrained"]).toContain(solver.solve(true).result);
            // still fully defined: the trim neither frees nor over-constrains anything
            expect(solver.diagnose().dofs).toBe(0);

            expectSameVertices(untrimmedVertices(solver, [corner.ref1, corner.ref2]), before);
            const point = ref(virtualCorner(solver).id, 0);
            const constraints = solver.toData().constraints;
            expect(constraints.find((c) => c.id === dims.left)!.datum).toBe(50);
            expect(constraints.find((c) => c.id === dims.bottom)!.datum).toBe(80);
            expect(spanOf(solver, ref(left, 0), point)).toBeCloseTo(50, 6);
            expect(spanOf(solver, point, ref(bottom, 1))).toBeCloseTo(80, 6);
            expect(solver.diagnose().redundant).toEqual([]);
        } finally {
            solver.dispose();
        }
    });

    // A corner found by position, with each end coincident with the origin on its own: both
    // coincidences come out as the same one on the virtual corner, and only one may stay.
    test("two coincidences with the origin collapse into one", () => {
        const solver = new SketchSolver(Plane.XY);
        try {
            const a = solver.addLine(0, 0, 20, 0);
            const b = solver.addLine(0, 0, 0, 20);
            for (const line of [a, b]) {
                solver.addConstraint({
                    kind: ConstraintKind.P2PCoincident,
                    refs: [ref(line, 0), originRef()],
                });
            }
            const found = findCorners(solver, [a, b], TOLERANCE);
            expect(found.isOk).toBe(true);
            expect(applyCornerOps(solver, found.value, { method: "fillet", radius: 5 }).isOk).toBe(true);
            const point = virtualCorner(solver);
            const toOrigin = solver
                .toData()
                .constraints.filter((c) => c.refs.some((r) => r.entityId === originRef().entityId));
            expect(toOrigin.map((c) => c.refs)).toEqual([[ref(point.id, 0), originRef()]]);
            expect(solver.diagnose().redundant).toEqual([]);
        } finally {
            solver.dispose();
        }
    });

    test("editing the fillet radius later moves nothing outside the corner either", () => {
        const { solver, bottom, left } = originProfile({ leftLength: true, bottomLength: true });
        try {
            const corner = cornerOf(solver, bottom, left);
            const before = untrimmedVertices(solver, [corner.ref1, corner.ref2]);
            expect(applyCornerOps(solver, [corner], { method: "fillet", radius: 10 }).isOk).toBe(true);
            solver.solve(true);

            const radius = solver.toData().constraints.find((c) => c.kind === ConstraintKind.Radius)!;
            solver.setDatum(radius.id, 15);
            expect(["Ok", "OkUnderconstrained"]).toContain(solver.solve(true).result);
            expectSameVertices(untrimmedVertices(solver, [corner.ref1, corner.ref2]), before);
            expectFilletInside(solver, bottom, left, 15);
            const point = ref(virtualCorner(solver).id, 0);
            expect(solver.pointOf(point)[0]).toBeCloseTo(0, 6);
            expect(solver.pointOf(point)[1]).toBeCloseTo(0, 6);
        } finally {
            solver.dispose();
        }
    });

    // What undo does in the editor: it hands the solver the data it had before the commit.
    test.each(["fillet", "chamfer"] as const)("undo restores the corner exactly (%s)", (method) => {
        const { solver, bottom, left } = originProfile({ leftLength: true });
        try {
            const snapshot = solver.toData();
            expect(applyCornerOps(solver, [cornerOf(solver, bottom, left)], trimAt(method, 10)).isOk).toBe(
                true,
            );
            solver.solve(true);

            solver.reset(snapshot);
            solver.solve(true);
            expect(solver.toData()).toEqual(snapshot);
        } finally {
            solver.dispose();
        }
    });

    // The one constraint on the corner the virtual corner cannot take: a midpoint of the side
    // reads the corner end as one end of a segment, and the solver takes a segment only as two
    // points of one line.
    test("refuses a midpoint of a trimmed side, and says why", () => {
        const { solver, bottom, left } = originProfile();
        try {
            const mid = solver.addPoint(0, 25);
            solver.addConstraint({
                kind: ConstraintKind.Midpoint,
                refs: [ref(mid, 0), ref(left, 0), ref(left, 1)],
            });
            const found = findCorners(solver, [bottom, left], TOLERANCE);
            expect(found.isOk).toBe(false);
            expect(found.isOk ? "" : found.error).toBe(
                "error.sketch.cornerCarriesConstraintThatTrimWouldMidpoint",
            );
        } finally {
            solver.dispose();
        }
    });
});
