// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { type DimensionFieldsData, Plane, XYZ } from "@chili3d/core";
import { rs } from "@rstest/core";
import { SketchArcCommand } from "../../src/sketch/commands/sketchArc";
import { SketchCircleCommand } from "../../src/sketch/commands/sketchCircle";
import {
    arcSweepFields,
    ellipseMinorFields,
    polarFields,
    polygonFields,
    rectangleFields,
} from "../../src/sketch/commands/sketchDimensionFields";
import { SketchEllipseCommand } from "../../src/sketch/commands/sketchEllipse";
import { SketchLineCommand } from "../../src/sketch/commands/sketchLine";
import type { SketchPointSnapData } from "../../src/sketch/commands/sketchPointStep";
import { SketchPolygonCommand } from "../../src/sketch/commands/sketchPolygon";
import { SketchRectangleCommand } from "../../src/sketch/commands/sketchRectangle";
import { SketchEditor } from "../../src/sketch/editor/sketchEditor";
import { ConstraintKind, SKETCH_X_AXIS_ID } from "../../src/sketch/sketchModel";
import { type SketchDiagnostics, SketchSolver } from "../../src/sketch/solver";
import "./setup";

const at = (x: number, y: number) => new XYZ({ x, y, z: 0 });
const uvOf = (point: XYZ): [number, number] => [point.x, point.y];

const noDiagnostics = (): SketchDiagnostics => ({
    dofs: 0,
    conflicting: [],
    redundant: [],
    guardConflicts: [],
});

/** A stand-in editor whose solve really runs, so a typed dimension is checked against the sketch it lands on. */
function solvingEditor() {
    const solver = new SketchSolver(Plane.XY);
    const editor = {
        node: { plane: Plane.XY },
        solver,
        solve: rs.fn((_fine: boolean) => {
            solver.solve(true);
            editor.diagnostics = solver.diagnose();
        }),
        commit: rs.fn(() => {}),
        screenTolerance: () => 0,
        diagnostics: noDiagnostics(),
    };
    return editor;
}

type Editor = ReturnType<typeof solvingEditor>;

/**
 * Builds what the command's step `index` would, at the pointer `pointer`, with `values` typed
 * into its fields — the point the fields put the pick at, and the record of what was typed —
 * after the earlier picks `points`. Returns the fields so a test can read them too.
 */
function pickWithFields(
    command: object,
    editor: Editor,
    points: [number, number][],
    index: number,
    pointer: [number, number],
    values: (number | undefined)[],
): DimensionFieldsData {
    const getActive = rs.spyOn(SketchEditor, "getActive").mockReturnValue(editor as any);
    try {
        const stepDatas: object[] = points.map(([x, y]) => ({ point: at(x, y) }));
        (command as any).stepDatas = stepDatas;
        const data = (command as any).getSteps()[index].handleStepData() as SketchPointSnapData;
        const fields = data.dimensionFields!;
        stepDatas.push({ point: fields.apply(at(...pointer), values), fields: values });
        return fields;
    } finally {
        getActive.mockRestore();
    }
}

function execute(command: object, editor: Editor) {
    const getActive = rs.spyOn(SketchEditor, "getActive").mockReturnValue(editor as any);
    try {
        (command as any).executeMainTask();
    } finally {
        getActive.mockRestore();
    }
}

const constraintsOf = (editor: Editor, kind: ConstraintKind) =>
    editor.solver.toData().constraints.filter((c) => c.kind === kind);

function expectSolvable(editor: Editor) {
    const diagnostics = editor.solver.diagnose();
    expect(diagnostics.conflicting).toEqual([]);
    expect(diagnostics.redundant).toEqual([]);
}

describe("field geometry", () => {
    const first = () => at(0, 0);

    test("the rectangle reads its width under the bottom edge and its height beside the moving side", () => {
        const fields = rectangleFields(Plane.XY, first);
        const [width, height] = fields.read(at(-30, 20));
        expect(width.value).toBeCloseTo(30);
        expect(width.anchor).toEqual(at(-15, 0));
        expect(width.side).toEqual(at(0, -1));
        expect(height.value).toBeCloseTo(20);
        expect(height.anchor).toEqual(at(-30, 10));
        expect(height.side).toEqual(at(-1, 0));
    });

    test("a typed rectangle side holds, the other follows the pointer, each on the pointer's side", () => {
        const fields = rectangleFields(Plane.XY, first);
        expect(fields.apply(at(-30, 20), [50, undefined])).toEqual(at(-50, 20));
        expect(fields.apply(at(-30, -20), [undefined, 8])).toEqual(at(-30, -8));
        expect(fields.apply(undefined, [40, 25])).toEqual(at(40, 25));
    });

    test("a polar size keeps the pointer's direction; a typed angle keeps the pointer's reach", () => {
        const fields = polarFields(Plane.XY, first, { label: "", angle: true, hint: "prompt.fields.line" });
        const lengthOnly = fields.apply(at(0, 5), [10, undefined]);
        expect(lengthOnly.x).toBeCloseTo(0);
        expect(lengthOnly.y).toBeCloseTo(10);

        const angleOnly = fields.apply(at(10, 0), [undefined, 60]);
        // the pointer's reach along 60° is 10·cos 60° = 5
        expect(angleOnly.x).toBeCloseTo(2.5);
        expect(angleOnly.y).toBeCloseTo(5 * Math.sin(Math.PI / 3));

        const both = fields.apply(at(1, 1), [20, 90]);
        expect(both.x).toBeCloseTo(0);
        expect(both.y).toBeCloseTo(20);
    });

    test("a line's angle reads counter-clockwise from the X axis, in [0, 360)", () => {
        const fields = polarFields(Plane.XY, first, { label: "", angle: true, hint: "prompt.fields.line" });
        expect(fields.read(at(0, -10))[1].value).toBeCloseTo(270);
        expect(fields.read(at(-10, 0))[0].value).toBeCloseTo(10);
    });

    test("a diameter field shows twice the distance and halves what is typed", () => {
        const fields = polarFields(Plane.XY, first, { label: "Ø", scale: 2, hint: "prompt.fields.circle" });
        expect(fields.fields[0].measurement).toBe("diameter");
        expect(fields.read(at(3, 4))[0].value).toBeCloseTo(10);
        const rim = fields.apply(at(3, 4), [20]);
        expect(rim.x).toBeCloseTo(6);
        expect(rim.y).toBeCloseTo(8);
    });

    test("a typed sweep puts the end that far round the arc's circle", () => {
        const fields = arcSweepFields(Plane.XY, first, () => at(10, 0));
        expect(fields.read(at(0, 5))[0].value).toBeCloseTo(90);
        const end = fields.apply(at(0, 5), [180]);
        expect(end.x).toBeCloseTo(-10);
        expect(end.y).toBeCloseTo(0);
    });

    test("a typed side count is handed over, and handed back when cleared", () => {
        const set = rs.fn((_sides: number | undefined) => {});
        const fields = polygonFields(Plane.XY, first, () => 6, set);
        expect(fields.fields.map((f) => f.label)).toEqual(["R", "N"]);
        expect(fields.read(at(5, 0))[1].value).toBe(6);
        fields.apply(at(5, 0), [undefined, 5]);
        fields.apply(at(5, 0), [undefined, 2]);
        fields.apply(at(5, 0), [undefined, undefined]);
        expect(set.mock.calls.map(([sides]) => sides)).toEqual([5, undefined, undefined]);
    });

    test("a typed minor radius stands off the major axis on the pointer's side", () => {
        const fields = ellipseMinorFields(Plane.XY, first, () => at(10, 0));
        expect(fields.read(at(4, -3))[0].value).toBeCloseTo(3);
        const point = fields.apply(at(4, -3), [6]);
        expect(point.x).toBeCloseTo(0);
        expect(point.y).toBeCloseTo(-6);
    });
});

describe("tools commit what their fields were typed with", () => {
    test("the rectangle step offers width and height, and the hint names them", () => {
        const editor = solvingEditor();
        const fields = pickWithFields(new SketchRectangleCommand(), editor, [[0, 0]], 1, [30, 20], []);
        expect(fields.fields.map((f) => f.label)).toEqual(["↔", "↕"]);
        expect(fields.hint).toBe("prompt.fields.rectangle");
        editor.solver.dispose();
    });

    test("a rectangle with only its width typed takes that dimension alone", () => {
        const editor = solvingEditor();
        const command = new SketchRectangleCommand();
        pickWithFields(command, editor, [[0, 0]], 1, [30, 20], [50, undefined]);
        execute(command, editor);

        const gaps = constraintsOf(editor, ConstraintKind.P2LDistance);
        expect(gaps).toHaveLength(1);
        // the left edge's start, across to the right edge (ids: top 1, right 2, bottom 3, left 4)
        expect(gaps[0].refs).toEqual([
            { entityId: 4, pointIndex: 0 },
            { entityId: 2, pointIndex: 0 },
            { entityId: 2, pointIndex: 1 },
        ]);
        expectSolvable(editor);
        const [u] = editor.solver.pointOf({ entityId: 2, pointIndex: 0 });
        expect(u).toBeCloseTo(50, 6);
        editor.solver.dispose();
    });

    test("a rectangle with both sides typed takes both, and the pointer only chose the quadrant", () => {
        const editor = solvingEditor();
        const command = new SketchRectangleCommand();
        pickWithFields(command, editor, [[0, 0]], 1, [-3, -2], [40, 25]);
        execute(command, editor);

        expect(constraintsOf(editor, ConstraintKind.P2LDistance)).toHaveLength(2);
        expectSolvable(editor);
        expect(editor.solver.pointOf({ entityId: 2, pointIndex: 1 })).toEqual([-40, 0]);
        expect(editor.solver.pointOf({ entityId: 1, pointIndex: 0 })[1]).toBeCloseTo(-25, 6);
        editor.solver.dispose();
    });

    test("a line typed with a length and an angle takes a length and an angle to the X axis", () => {
        const editor = solvingEditor();
        const command = new SketchLineCommand();
        pickWithFields(command, editor, [[0, 0]], 1, [5, 5], [20, 30]);
        execute(command, editor);

        expect(constraintsOf(editor, ConstraintKind.P2PDistance)).toHaveLength(1);
        const angles = constraintsOf(editor, ConstraintKind.Angle);
        expect(angles).toHaveLength(1);
        expect(angles[0].refs.slice(0, 2).map((r) => r.entityId)).toEqual([
            SKETCH_X_AXIS_ID,
            SKETCH_X_AXIS_ID,
        ]);
        expectSolvable(editor);
        const [x, y] = editor.solver.pointOf({ entityId: 1, pointIndex: 1 });
        expect(x).toBeCloseTo(20 * Math.cos(Math.PI / 6), 6);
        expect(y).toBeCloseTo(10, 6);
        editor.solver.dispose();
    });

    test.each([
        { angle: 0, kind: ConstraintKind.Horizontal },
        { angle: 180, kind: ConstraintKind.Horizontal },
        { angle: 90, kind: ConstraintKind.Vertical },
        { angle: 270, kind: ConstraintKind.Vertical },
    ])("a line typed at $angle° is held by one $kind constraint, no angle", ({ angle, kind }) => {
        const editor = solvingEditor();
        const command = new SketchLineCommand();
        pickWithFields(command, editor, [[0, 0]], 1, [3, 4], [undefined, angle]);
        execute(command, editor);

        expect(constraintsOf(editor, kind)).toHaveLength(1);
        expect(constraintsOf(editor, ConstraintKind.Angle)).toHaveLength(0);
        expect(constraintsOf(editor, ConstraintKind.P2PDistance)).toHaveLength(0);
        expectSolvable(editor);
        editor.solver.dispose();
    });

    test("a circle typed Ø takes a radius dimension that reads as a diameter", () => {
        const editor = solvingEditor();
        const command = new SketchCircleCommand();
        const fields = pickWithFields(command, editor, [[2, 2]], 1, [5, 2], [30]);
        expect(fields.fields[0].label).toBe("Ø");
        execute(command, editor);

        const radii = constraintsOf(editor, ConstraintKind.Radius);
        expect(radii).toHaveLength(1);
        expect(radii[0].display).toBe("diameter");
        expect(editor.solver.entity(1)!.params[2]).toBeCloseTo(15, 6);
        editor.solver.dispose();
    });

    test("an arc typed R at its start and a sweep at its end takes the radius", () => {
        const editor = solvingEditor();
        const command = new SketchArcCommand();
        pickWithFields(command, editor, [[0, 0]], 1, [3, 0], [12]);
        const start = uvOf((command as any).stepDatas[1].point);
        expect(start[0]).toBeCloseTo(12);

        // the end step, on top of the centre and the start just placed
        const getActive = rs.spyOn(SketchEditor, "getActive").mockReturnValue(editor as any);
        try {
            const data = (command as any).getSteps()[2].handleStepData() as SketchPointSnapData;
            expect(data.dimensionFields!.fields[0].label).toBe("∠");
            const end = data.dimensionFields!.apply(at(0, 1), [90]);
            (command as any).stepDatas.push({ point: end, fields: [90] });
        } finally {
            getActive.mockRestore();
        }
        execute(command, editor);

        expect(constraintsOf(editor, ConstraintKind.Radius)).toHaveLength(1);
        expectSolvable(editor);
        const [ex, ey] = editor.solver.pointOf({ entityId: 1, pointIndex: 2 });
        expect(ex).toBeCloseTo(0, 6);
        expect(ey).toBeCloseTo(12, 6);
        editor.solver.dispose();
    });

    test("a polygon typed R and N builds that many sides, sized on its carrier", () => {
        const editor = solvingEditor();
        const command = new SketchPolygonCommand();
        pickWithFields(command, editor, [[0, 0]], 1, [1, 0], [10, 5]);
        execute(command, editor);

        const lines = editor.solver.toData().entities.filter((e) => e.type === "line");
        expect(lines).toHaveLength(5);
        expect(command.sides).toBe(5);
        expect(constraintsOf(editor, ConstraintKind.Radius)).toHaveLength(1);
        expectSolvable(editor);
        editor.solver.dispose();
    });

    test("an ellipse typed r at its minor pick takes the centre-to-minor-point distance", () => {
        const editor = solvingEditor();
        const command = new SketchEllipseCommand();
        pickWithFields(command, editor, [[0, 0]], 1, [10, 0], [undefined, undefined]);
        // the major pick was not typed: drop the record, as a click leaves none
        (command as any).stepDatas[1] = { point: at(10, 0) };
        const getActive = rs.spyOn(SketchEditor, "getActive").mockReturnValue(editor as any);
        try {
            const data = (command as any).getSteps()[2].handleStepData() as SketchPointSnapData;
            (command as any).stepDatas.push({
                point: data.dimensionFields!.apply(at(3, 2), [4]),
                fields: [4],
            });
        } finally {
            getActive.mockRestore();
        }
        execute(command, editor);

        const distances = constraintsOf(editor, ConstraintKind.P2PDistance);
        expect(distances).toHaveLength(1);
        expect(distances[0].refs[1]).toEqual({ entityId: 1, pointIndex: 2 });
        expectSolvable(editor);
        editor.solver.dispose();
    });
});
