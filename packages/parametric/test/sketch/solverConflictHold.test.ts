// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { Plane } from "@chili3d/core";
import { ConstraintKind, type SketchPointRef } from "../../src/sketch/sketchModel";
import { SketchSolver } from "../../src/sketch/solver";
import { equalConstraintFor } from "../../src/sketch/solverEntities";
import "./setup";

function ends(line: number): [SketchPointRef, SketchPointRef] {
    return [
        { entityId: line, pointIndex: 0 },
        { entityId: line, pointIndex: 1 },
    ];
}

function length(solver: SketchSolver, line: number): number {
    const [a, b] = ends(line).map((ref) => solver.pointOf(ref));
    return Math.hypot(b[0] - a[0], b[1] - a[1]);
}

/** Two separate lines dimensioned 60 and 25, solved. */
function twoDimensionedLines() {
    const solver = new SketchSolver(Plane.XY);
    const a = solver.addLine(0, 0, 55, 0);
    const b = solver.addLine(0, 20, 30, 20);
    const da = solver.addConstraint({ kind: ConstraintKind.P2PDistance, refs: ends(a), datum: 60 });
    const db = solver.addConstraint({ kind: ConstraintKind.P2PDistance, refs: ends(b), datum: 25 });
    const outcome = solver.solve(true);
    expect(outcome.result).not.toBe("Conflicting");
    expect(length(solver, a)).toBeCloseTo(60, 6);
    expect(length(solver, b)).toBeCloseTo(25, 6);
    return { solver, a, b, da, db };
}

describe("SketchSolver — a conflicting constraint does not move the geometry", () => {
    test("equal on two lines dimensioned 60 and 25 keeps them at 60 and 25", () => {
        const { solver, a, b, da, db } = twoDimensionedLines();
        const before = solver.entities();
        const equal = equalConstraintFor("line", a, b)!;
        const id = solver.addConstraint({ kind: equal.kind, refs: equal.refs });

        const outcome = solver.solve(true);

        expect(outcome.result).toBe("Conflicting");
        expect(outcome.held).toBe(true);
        expect(length(solver, a)).toBeCloseTo(60, 6);
        expect(length(solver, b)).toBeCloseTo(25, 6);
        expect(solver.entities()).toEqual(before);
        // still there, and named by the diagnostics together with what it clashes with
        const conflicting = solver.diagnose().conflicting;
        expect(conflicting).toContain(id);
        expect(conflicting.some((c) => c === da || c === db)).toBe(true);
    });

    test("a redundant but consistent constraint is not a conflict and moves nothing", () => {
        const solver = new SketchSolver(Plane.XY);
        const line = solver.addLine(0, 0, 40, 0);
        solver.addConstraint({ kind: ConstraintKind.Horizontal, refs: ends(line) });
        solver.addConstraint({ kind: ConstraintKind.P2PDistance, refs: ends(line), datum: 40 });
        expect(solver.solve(true).result).not.toBe("Conflicting");
        const before = solver.entities();

        // the same horizontal again: says nothing new, contradicts nothing
        const id = solver.addConstraint({ kind: ConstraintKind.Horizontal, refs: ends(line) });
        const outcome = solver.solve(true);

        expect(outcome.result).not.toBe("Conflicting");
        expect(outcome.held).toBeUndefined();
        expect(solver.entities()).toEqual(before);
        const diagnostics = solver.diagnose();
        expect(diagnostics.conflicting).toEqual([]);
        expect(diagnostics.redundant).toContain(id);
    });

    test("removing the conflicting constraint restores a solved sketch", () => {
        const { solver, a, b } = twoDimensionedLines();
        const equal = equalConstraintFor("line", a, b)!;
        const id = solver.addConstraint({ kind: equal.kind, refs: equal.refs });
        expect(solver.solve(true).result).toBe("Conflicting");

        solver.removeConstraint(id);
        const outcome = solver.solve(true);

        expect(outcome.result).not.toBe("Conflicting");
        expect(outcome.held).toBeUndefined();
        expect(solver.diagnose().conflicting).toEqual([]);
        expect(length(solver, a)).toBeCloseTo(60, 6);
        expect(length(solver, b)).toBeCloseTo(25, 6);
    });

    test("a datum edit the sketch cannot hold does not take, and a consistent one then does", () => {
        const { solver, a, b, da } = twoDimensionedLines();
        const equal = equalConstraintFor("line", a, b)!;
        const id = solver.addConstraint({ kind: equal.kind, refs: equal.refs });
        solver.solve(true);
        solver.removeConstraint(id);
        solver.solve(true);

        solver.setDatum(da, 70);
        expect(solver.solve(true).result).not.toBe("Conflicting");
        expect(length(solver, a)).toBeCloseTo(70, 6);
    });

    test("a sketch loaded already conflicting keeps the geometry it was saved with", () => {
        const { solver, a, b } = twoDimensionedLines();
        const equal = equalConstraintFor("line", a, b)!;
        solver.addConstraint({ kind: equal.kind, refs: equal.refs });
        solver.solve(true);
        const saved = solver.toData();

        const reopened = new SketchSolver(Plane.XY, saved);
        const outcome = reopened.solve(true);

        expect(outcome.result).toBe("Conflicting");
        expect(length(reopened, a)).toBeCloseTo(60, 6);
        expect(length(reopened, b)).toBeCloseTo(25, 6);
    });
});
