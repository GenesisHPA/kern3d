// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    ANGLE_UNITS,
    type AsyncController,
    BoundingBox,
    Combobox,
    command,
    GetOrSelectNodeStep,
    type I18nKeys,
    type IDocument,
    type IStep,
    LENGTH_UNITS,
    type Line,
    type Matrix4,
    MultistepCommand,
    type ParameterValue,
    PointStep,
    PubSub,
    property,
    SelectShapeStep,
    type ShapeType,
    ShapeTypes,
    type SnapResult,
    Transaction,
    type VisualNode,
    VisualStates,
    XYZ,
} from "@chili3d/core";
import { axisOfShape, footOnAxis, hasAxis, type MoveCopyValues, moveCopyMatrix } from "./moveCopyMath";
import { type DraggablePlacement, MoveGizmoHandler, type WorldTurn } from "./moveGizmo";
import { AXIS_OR_MODEL_NODES } from "./patternSources";
import {
    applyPlacement,
    confirmPlacement,
    isPlaceableNode,
    type PlacementPreviewHandler,
    placementBoundingBox,
} from "./placementPreview";

export { type MoveCopyValues, moveCopyMatrix } from "./moveCopyMath";

/** «Ось поворота»: the world X/Y/Z rings, or one ring about an axis picked in the model. */
export const MOVE_COPY_AXIS_MODES = [
    "option.moveCopy.axisWorld",
    "option.moveCopy.axisPicked",
] as const satisfies readonly I18nKeys[];

const GROUP_MOVE: I18nKeys = "option.moveCopy.groupMove";
const GROUP_ROTATE: I18nKeys = "option.moveCopy.groupRotate";
const GROUP_PIVOT: I18nKeys = "option.moveCopy.groupPivot";
const WORLD_AXES = [{ property: "axisMode", value: MOVE_COPY_AXIS_MODES[0] }];
const PICKED_AXIS = [{ property: "axisMode", value: MOVE_COPY_AXIS_MODES[1] }];

/**
 * Move/Copy (free move): select bodies, sketches or assembly components, then drag the
 * manipulator — arrows slide along X/Y/Z, rings turn — or type the values in the panel; the
 * moved items show where they will land, and confirm commits in one undo step. The turns are
 * about the world X/Y/Z axes through the pivot (the selection's bounding-box centre, or a
 * picked point), or about an axis picked in the model (an edge, a sketch line, a construction
 * axis, the axis of a cylinder or a circle).
 */
@command({ key: "modify.moveCopy", icon: "icon-move" })
export class MoveCopyCommand extends MultistepCommand implements DraggablePlacement {
    @property("option.moveCopy.dx", { unit: LENGTH_UNITS, group: GROUP_MOVE })
    get dx(): ParameterValue {
        return this.getPrivateValue("dx", 0);
    }
    set dx(value: ParameterValue) {
        this.setProperty("dx", value, () => this._preview?.refresh());
    }

    @property("option.moveCopy.dy", { unit: LENGTH_UNITS, group: GROUP_MOVE })
    get dy(): ParameterValue {
        return this.getPrivateValue("dy", 0);
    }
    set dy(value: ParameterValue) {
        this.setProperty("dy", value, () => this._preview?.refresh());
    }

    @property("option.moveCopy.dz", { unit: LENGTH_UNITS, group: GROUP_MOVE })
    get dz(): ParameterValue {
        return this.getPrivateValue("dz", 0);
    }
    set dz(value: ParameterValue) {
        this.setProperty("dz", value, () => this._preview?.refresh());
    }

    @property("option.moveCopy.axisMode", {
        group: GROUP_ROTATE,
        combobox: Combobox.from([...MOVE_COPY_AXIS_MODES]),
    })
    get axisMode(): I18nKeys {
        return this.getPrivateValue("axisMode", MOVE_COPY_AXIS_MODES[0]);
    }
    set axisMode(value: I18nKeys) {
        if (!this.setProperty("axisMode", value)) return;
        // the axis pick is a step of its own (see `pickPivot`)
        if (this.controller !== undefined) void this.restart();
    }

    @property("option.moveCopy.rx", { unit: ANGLE_UNITS, group: GROUP_ROTATE, dependencies: WORLD_AXES })
    get rx(): ParameterValue {
        return this.getPrivateValue("rx", 0);
    }
    set rx(value: ParameterValue) {
        this.setProperty("rx", value, () => this._preview?.refresh());
    }

    @property("option.moveCopy.ry", { unit: ANGLE_UNITS, group: GROUP_ROTATE, dependencies: WORLD_AXES })
    get ry(): ParameterValue {
        return this.getPrivateValue("ry", 0);
    }
    set ry(value: ParameterValue) {
        this.setProperty("ry", value, () => this._preview?.refresh());
    }

    @property("option.moveCopy.rz", { unit: ANGLE_UNITS, group: GROUP_ROTATE, dependencies: WORLD_AXES })
    get rz(): ParameterValue {
        return this.getPrivateValue("rz", 0);
    }
    set rz(value: ParameterValue) {
        this.setProperty("rz", value, () => this._preview?.refresh());
    }

    @property("option.moveCopy.angle", { unit: ANGLE_UNITS, group: GROUP_ROTATE, dependencies: PICKED_AXIS })
    get angle(): ParameterValue {
        return this.getPrivateValue("angle", 0);
    }
    set angle(value: ParameterValue) {
        this.setProperty("angle", value, () => this._preview?.refresh());
    }

    @property("option.moveCopy.pickPivot", { group: GROUP_PIVOT, dependencies: WORLD_AXES })
    get pickPivot(): boolean {
        return this.getPrivateValue("pickPivot", false);
    }
    set pickPivot(value: boolean) {
        if (!this.setProperty("pickPivot", value)) return;
        // The pivot pick is a step of its own; restart so the step list matches. Only while
        // a step runs: restoring the cached value before the run must not commit twice.
        if (this.controller !== undefined) void this.restart();
    }

    @property("option.moveCopy.copy")
    get isClone(): boolean {
        return this.getPrivateValue("isClone", false);
    }
    set isClone(value: boolean) {
        this.setProperty("isClone", value, () => this._preview?.refresh());
    }

    private _preview: PlacementPreviewHandler | undefined;
    private _center: XYZ | undefined;
    private _lastError: string | undefined;
    private _axisStep: number | undefined;
    private _pivotStep: number | undefined;

    get models(): readonly VisualNode[] {
        return (this.stepDatas[0]?.nodes ?? []) as unknown as VisualNode[];
    }

    /**
     * The offsets and turns are relative to where the items are now, so each run starts from
     * zero: the command cache would otherwise bring back the last run's values, preview the
     * items moved again and apply the same move twice. «Копия», the axis mode and the pivot
     * choice are kept.
     */
    static readonly RELATIVE_FIELDS = ["dx", "dy", "dz", "rx", "ry", "rz", "angle"] as const;

    resetRelativeValues(): void {
        // through the setters, so an already open command panel shows the zeros too
        for (const field of MoveCopyCommand.RELATIVE_FIELDS) this[field] = 0;
    }

    protected override beforeExecute(): void {
        super.beforeExecute();
        this.resetRelativeValues();
    }

    get usesPickedAxis(): boolean {
        return this.axisMode === MOVE_COPY_AXIS_MODES[1];
    }

    protected override getSteps(): IStep[] {
        const steps: IStep[] = [
            new GetOrSelectNodeStep("prompt.select.models", {
                multiple: true,
                filter: { allow: isPlaceableNode },
            }),
        ];
        this._axisStep = undefined;
        this._pivotStep = undefined;
        if (this.usesPickedAxis) {
            this._axisStep = steps.length;
            steps.push(
                new SelectShapeStep(
                    (ShapeTypes.edge | ShapeTypes.face) as ShapeType,
                    "prompt.moveCopy.axis",
                    {
                        shapeFilter: { allow: hasAxis },
                        // a construction axis is reference geometry, and the one most worth turning about
                        allowReferenceGeometry: true,
                        nodeFilter: AXIS_OR_MODEL_NODES,
                        keepSelection: true,
                        highlightState: VisualStates.edgeHighlight,
                        selectedState: VisualStates.edgeSelected,
                    },
                ),
            );
        } else if (this.pickPivot) {
            this._pivotStep = steps.length;
            steps.push(new PointStep("prompt.moveCopy.pivot", undefined, true));
        }
        steps.push(new MoveCopyConfirmStep(this));
        return steps;
    }

    protected override onRestarting(): void {
        super.onRestarting();
        this._center = undefined;
    }

    setPreview(preview: PlacementPreviewHandler | undefined): void {
        this._preview = preview;
    }

    /** The centre of the selection's bounding box. */
    private center(): XYZ {
        this._center ??= BoundingBox.center(placementBoundingBox(this.models));
        return this._center;
    }

    /** The picked point, or the centre of the selection's bounding box. */
    pivot(): XYZ {
        const picked = this._pivotStep === undefined ? undefined : this.stepDatas[this._pivotStep]?.point;
        return picked ?? this.center();
    }

    /** The picked axis in world space, or undefined while the turns are about X/Y/Z. */
    pickedAxis(): Line | undefined {
        if (this._axisStep === undefined) return undefined;
        const pick = this.stepDatas[this._axisStep]?.shapes?.[0];
        return pick === undefined ? undefined : axisOfShape(pick.shape, pick.transform);
    }

    turnCenter(): XYZ {
        const axis = this.pickedAxis();
        return axis === undefined ? this.pivot() : footOnAxis(axis, this.center());
    }

    /** The values typed so far, resolved; undefined (with a toast) when one does not resolve. */
    values(): (MoveCopyValues & { angle: number }) | undefined {
        const resolved = { dx: 0, dy: 0, dz: 0, rx: 0, ry: 0, rz: 0, angle: 0 };
        for (const key of ["dx", "dy", "dz"] as const) {
            const value = this.resolveParameter(this[key], LENGTH_UNITS);
            if (!value.isOk) return this.report(value.error);
            resolved[key] = value.value;
        }
        for (const key of ["rx", "ry", "rz", "angle"] as const) {
            const value = this.resolveParameter(this[key], ANGLE_UNITS);
            if (!value.isOk) return this.report(value.error);
            resolved[key] = value.value;
        }
        this._lastError = undefined;
        return resolved;
    }

    /** The translation typed or dragged so far (zero while a value does not resolve). */
    offset(): XYZ {
        const v = this.values();
        return v === undefined ? XYZ.zero : new XYZ({ x: v.dx, y: v.dy, z: v.dz });
    }

    /** The manipulator's drag: the three offsets at once, redrawn once. */
    setOffset(offset: XYZ): void {
        const round = (x: number) => Math.round(x * 1000) / 1000 + 0;
        // each value tells the panel; the preview is rebuilt once, after all three
        this.setProperty("dx", round(offset.x));
        this.setProperty("dy", round(offset.y));
        this.setProperty("dz", round(offset.z));
        this._preview?.refresh();
    }

    worldTurn(): WorldTurn {
        const v = this.values();
        return v === undefined ? { rx: 0, ry: 0, rz: 0 } : { rx: v.rx, ry: v.ry, rz: v.rz };
    }

    setWorldTurn(turn: WorldTurn): void {
        const round = (x: number) => Math.round(x * 1000) / 1000 + 0;
        this.setProperty("rx", round(turn.rx));
        this.setProperty("ry", round(turn.ry));
        this.setProperty("rz", round(turn.rz));
        this._preview?.refresh();
    }

    axisAngle(): number {
        return this.values()?.angle ?? 0;
    }

    setAxisAngle(degrees: number): void {
        this.angle = Math.round(degrees * 1000) / 1000 + 0;
    }

    transform(): Matrix4 | undefined {
        const values = this.values();
        if (values === undefined) return undefined;
        const axis = this.pickedAxis();
        return moveCopyMatrix(
            values,
            this.pivot(),
            axis === undefined ? undefined : { axis, angle: values.angle },
        );
    }

    private report(error: string): undefined {
        if (this._lastError !== error) {
            this._lastError = error;
            PubSub.default.pub("showToast", "error.default:{0}", error);
        }
        return undefined;
    }

    protected override executeMainTask(): void {
        const transform = this.transform();
        if (transform === undefined) return;
        Transaction.execute(this.document, "move/copy", () => {
            applyPlacement(this.models, transform, this.isClone);
            this.document.visual.update();
        });
    }
}

class MoveCopyConfirmStep implements IStep {
    constructor(private readonly command: MoveCopyCommand) {}

    execute(document: IDocument, controller: AsyncController): Promise<SnapResult | undefined> {
        return confirmPlacement(
            document,
            controller,
            this.command,
            "prompt.moveCopy.confirm",
            (preview) => this.command.setPreview(preview),
            (d, c) => new MoveGizmoHandler(d, c, this.command),
        );
    }
}

/**
 * Сборка ▸ «Повернуть/сдвинуть»: the same Move/Copy and its manipulator, under the name someone
 * turning a component looks for. The point-pick Rotate there was hard to hit (0.9.14 feedback).
 */
@command({ key: "assemble.moveRotate", icon: "icon-rotate" })
export class AssemblyMoveRotateCommand extends MoveCopyCommand {}
