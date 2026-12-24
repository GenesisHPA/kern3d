// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { Config, VisualConfig } from "../../config";
import type { IDocument } from "../../document";
import { AsyncController, type MessageType, Precision, PubSub, Result } from "../../foundation";
import { I18n, type I18nKeys } from "../../i18n";
import type { XYZ } from "../../math";
import { NOT_REFERENCE_GEOMETRY_FILTER } from "../../selectionFilter";
import { MeshDataUtils, type ShapeType, ShapeTypes } from "../../shape";
import { ObjectSnapTypes, ObjectSnapTypeUtils } from "../../snapType";
import { type IEventHandler, type IView, type MeshOption, screenDistance } from "../../visual";
import { parseDimensionInput } from "../dimension";
import { DIMENSION_FIELD_START_KEYS, DimensionFieldModel } from "../dimensionFields";
import type { ISnap, MouseAndDetected, SnapData, SnapResult } from "../snap";

type SnapState = "idle" | "snapping" | "inputing" | "cancelled" | "completed";

export abstract class SnapEventHandler<D extends SnapData = SnapData> implements IEventHandler {
    private _tempPoint?: number;
    private _tempShapes?: number[];
    protected showTempPoint: boolean = true;
    protected _snaped?: SnapResult;
    private _state: SnapState = "idle";

    /** The step's dimension fields (see `SnapData.dimensionFields`), when it has any. */
    private readonly fields?: DimensionFieldModel;
    /** Where the pointer put the pick before the typed values moved it. */
    private rawPoint?: XYZ;
    /** The last pick the pointer made in the view — what OK takes once the pointer left it. */
    private lastValid?: SnapResult;
    /** The command panel's OK while this step is up (`confirmable`). */
    private confirmBar?: AsyncController;
    /** The view the fields are drawn over: the one the pointer or the keys were last in. */
    private fieldView?: IView;
    private fieldsShown = false;

    facePreviewOpion: MeshOption = { meshOpacity: 1 };
    /** Mesh option for the snapped-point marker; undefined keeps the default depth-tested rendering. */
    tempPointOption?: MeshOption;
    isEnabled: boolean = true;

    constructor(
        readonly document: IDocument,
        readonly controller: AsyncController,
        readonly snaps: ISnap[],
        readonly data: D,
    ) {
        this.showTempShape(undefined);
        controller.onCancelled(() => this.handleCancel());
        controller.onCompleted(() => this.handleSuccess());
        data.onPreviewReady?.(this.redrawPreview);
        SnapEventHandler.active = this.redrawPreview;
        if (data.dimensionFields !== undefined) {
            this.fields = new DimensionFieldModel(data.dimensionFields, {
                onValuesChanged: this.followTypedValues,
                onCommit: this.commitFields,
            });
        }
    }

    /** The redraw of the step being picked right now (see `redrawActivePreview`). */
    private static active: (() => void) | undefined;

    /**
     * Redraws the preview of the step being picked now — what a command calls when one of its
     * panel options changed, so the edit shows at once instead of on the next pointer move.
     * Harmless with no step up (the redraw of a finished step does nothing).
     */
    static redrawActivePreview(): void {
        SnapEventHandler.active?.();
    }

    get snaped() {
        return this._snaped;
    }
    get state() {
        return this._state;
    }

    dispose() {
        this._snaped = undefined;
        this._state = "completed";
    }

    private handleSuccess() {
        if (this._state === "completed") return;

        this._state = "completed";
        this.recordTypedFields();
        this.controller.success();
        this.cleanupResources();
    }

    private handleCancel() {
        if (this._state === "cancelled") return;

        this._state = "cancelled";
        this.controller.cancel();
        this.cleanupResources();
    }

    private cleanupResources() {
        if (this.confirmBar !== undefined) {
            this.confirmBar = undefined;
            PubSub.default.pub("clearConfirmControl");
        }
        this.clearSnapPrompt();
        this.clearInput();
        this.removeTempVisuals();
        this.snaps.forEach((snap) => snap.clear());
    }

    private clearInput() {
        PubSub.default.pub("clearInput");
        if (this.fieldsShown) {
            this.fieldsShown = false;
            PubSub.default.pub("clearDimensionFields");
        }
    }

    pointerMove(view: IView, event: PointerEvent): void {
        this._state = "snapping";
        this.removeTempVisuals();
        this.updateSnapPoint(view, event);
        this.updateVisualFeedback(view);
    }

    private updateSnapPoint(view: IView, event: PointerEvent) {
        this.setSnaped(view, event);
        if (this.fields !== undefined) {
            this.rawPoint = this._snaped?.point;
            this.applyFields(view);
        }
        if (this._snaped) {
            this.lastValid = this._snaped;
            this.showConfirmBar();
            this.showSnapPrompt(this._snaped);
        } else {
            this.clearSnapPrompt();
        }
    }

    /**
     * Whether the command panel shows OK while this step is up. A step that measures a size from
     * a point already placed (a length, an angle) has a preview to accept: without OK the panel
     * offered only «Отмена», and a size typed into the panel could be built only by a click in
     * the view. Off for a free point pick — OK there would place a point the pointer only
     * passed over.
     */
    protected get confirmable(): boolean {
        return false;
    }

    /** OK on the panel, once the step has a pick to accept. */
    private showConfirmBar(): void {
        if (!this.confirmable || this.confirmBar !== undefined) return;
        const bar = new AsyncController();
        bar.onCompleted(() => this.confirmCurrent());
        bar.onCancelled(() => this.handleCancel());
        this.confirmBar = bar;
        PubSub.default.pub("showConfirmControl", bar);
    }

    /**
     * OK: what the view shows is built — the typed values if any were typed, else the last pick
     * the pointer made (moving to the panel took the pointer out of the view).
     */
    confirmCurrent(): void {
        if (this._state === "completed" || this._state === "cancelled") return;
        if (this.fields?.values().some((value) => value !== undefined) && this.fieldView !== undefined) {
            this.fields.commit();
            return;
        }
        this._snaped ??= this.lastValid;
        if (this._snaped) this.handleSuccess();
    }

    private updateVisualFeedback(view: IView) {
        this.showTempShape(this._snaped?.point);
        view.document.visual.update();
    }

    protected setSnaped(view: IView, event: PointerEvent) {
        this.findSnapPoint(SnapEventHandler.detectShapeType(), view, event);

        this.snaps.forEach((snap) => snap.handleSnaped?.(view.document.visual.document, this._snaped));
    }

    /**
     * The shapes a snap round detects. Vertices are requested only when vertex snapping
     * is on: reading a body's points builds its whole point mesh and one wrapper per
     * topological vertex, which a session that cannot snap to a vertex has no use for.
     */
    private static detectShapeType(): ShapeType {
        const base = (ShapeTypes.edge | ShapeTypes.face) as ShapeType;
        return ObjectSnapTypeUtils.hasType(Config.instance.snapType, ObjectSnapTypes.vertex)
            ? ((base | ShapeTypes.vertex) as ShapeType)
            : base;
    }

    private findNearestFeaturePoint(view: IView, event: PointerEvent) {
        let minDist = Number.MAX_VALUE;
        let nearest;

        for (const point of this.data.featurePoints || []) {
            if (point.when && !point.when()) continue;

            const dist = screenDistance(view, event.offsetX, event.offsetY, point.point);
            if (dist < minDist) {
                minDist = dist;
                nearest = point;
            }
        }

        return minDist < Config.instance.SnapDistance ? nearest : undefined;
    }

    protected findSnapPoint(shapeType: ShapeType, view: IView, event: PointerEvent) {
        const featurePoint = this.findNearestFeaturePoint(view, event);
        if (featurePoint) {
            this._snaped = {
                view,
                point: featurePoint.point,
                info: featurePoint.prompt,
                shapes: [],
                type: "feature",
            };
        } else {
            const detected = this.detectShapes(shapeType, view, event);
            for (const snap of this.snaps) {
                const snaped = snap.snap(detected);
                if (snaped && this.validateSnapPoint(snaped)) {
                    this._snaped = snaped;
                    return;
                }
            }
        }
    }

    private validateSnapPoint(snaped: SnapResult) {
        return !this.data.validator || this.data.validator(snaped.point!);
    }

    private detectShapes(shapeType: ShapeType, view: IView, event: MouseEvent): MouseAndDetected {
        const shapes = view.detectShapes(
            shapeType,
            event.offsetX,
            event.offsetY,
            this.data.filter,
            NOT_REFERENCE_GEOMETRY_FILTER,
            this.data.includeHiddenVisuals,
        );
        return {
            shapes,
            view,
            mx: event.offsetX,
            my: event.offsetY,
            filter: this.data.filter,
            includeHiddenVisuals: this.data.includeHiddenVisuals,
        };
    }

    protected clearSnapPrompt() {
        PubSub.default.pub("clearFloatTip");
    }

    protected showSnapPrompt(snaped: SnapResult) {
        const prompt = this.formatSnapPrompt(snaped);
        if (!prompt) {
            this.clearSnapPrompt();
            return;
        }
        PubSub.default.pub("showFloatTip", prompt);
    }

    protected formatSnapPrompt(
        snaped: SnapResult,
    ): HTMLElement | { level: MessageType; msg: string; hint?: string } | undefined {
        if (this.fields !== undefined) {
            // the fields on the shape are the readout: the tip only says how to type into them
            const hint = I18n.translate(this.fields.data.hint);
            return snaped.info ? { level: "info", msg: snaped.info, hint } : { level: "info", msg: hint };
        }
        let prompt = this.data.prompt?.(snaped);
        if (!prompt) {
            const distance = snaped.distance ?? snaped.refPoint?.distanceTo(snaped.point!);
            if (distance) {
                prompt = this.formatSnapDistance(distance);
            }
        }

        if (!prompt && !snaped.info) {
            return undefined;
        }

        return {
            level: "info",
            msg: [snaped.info, prompt].filter((x) => x !== undefined).join(" -> "),
            // A measured value can be typed instead of picked: say so, the box opens only on a key.
            ...(prompt ? { hint: I18n.translate("prompt.typeValue") } : {}),
        };
    }

    protected formatSnapDistance(num: number) {
        return num.toFixed(2);
    }

    private removeTempVisuals() {
        this.removeTempShapes();
        this.snaps.forEach((snap) => snap.removeDynamicObject());
    }

    private showTempShape(point: XYZ | undefined) {
        if (point && this.showTempPoint) {
            const data = MeshDataUtils.createVertexMesh(
                point,
                VisualConfig.temporaryVertexSize,
                VisualConfig.temporaryVertexColor,
            );
            this._tempPoint = this.document.visual.context.displayMesh([data], this.tempPointOption);
        }

        this._tempShapes = this.data.preview?.(point)?.map((shape) =>
            this.document.visual.context.displayMesh(
                [shape],
                shape.opacity === undefined && shape.onTop === undefined
                    ? this.facePreviewOpion
                    : {
                          ...this.facePreviewOpion,
                          ...(shape.opacity === undefined ? {} : { meshOpacity: shape.opacity }),
                          ...(shape.onTop === undefined ? {} : { onTop: shape.onTop }),
                      },
            ),
        );
    }

    /**
     * Draw the preview again where the pointer last snapped to. This is the function
     * `SnapData.onPreviewReady` is handed.
     *
     * What the preview is made of is the command's decision, and its parameters can be edited
     * while the step is being picked — a line of text, a height, a font. Pointer movement is
     * otherwise the only thing that redraws it, which would leave an edit showing nothing
     * until the pointer happened to move next.
     */
    private readonly redrawPreview = () => {
        // A caller is handed this function and may hold it past the step, so it has to be
        // harmless then: drawing would leave temp shapes in the viewport that the cleanup
        // the step already ran is not going to take away again.
        if (this._state === "completed" || this._state === "cancelled") return;

        this.removeTempShapes();
        this.showTempShape(this._snaped?.point);
        this.document.visual.update();
    };

    private removeTempShapes() {
        if (this._tempPoint) {
            this.document.visual.context.removeMesh(this._tempPoint);
            this._tempPoint = undefined;
        }
        this._tempShapes?.forEach((id) => {
            this.document.visual.context.removeMesh(id);
        });
        this.document.visual.update();
        this._tempShapes = undefined;
    }

    pointerDown(view: IView, event: PointerEvent): void {
        if (event.pointerType === "mouse" && event.button === 0) {
            if (this._snaped) {
                this.handleSuccess();
            } else {
                PubSub.default.pub("showToast", "toast.snap.notFoundValidPoint");
            }
        }
    }

    pointerUp(view: IView, event: PointerEvent): void {
        if (event.pointerType !== "mouse" && event.isPrimary && this._snaped) {
            this.handleSuccess();
        }
    }

    pointerOut(view: IView, event: PointerEvent) {
        this._snaped = undefined;
    }

    mouseWheel(view: IView, event: WheelEvent): void {
        view.update();
        // the fields stand on the shape, so a zoom moves them with it
        if (this.fieldsShown) this.applyFields(view);
    }

    keyDown(view: IView, event: KeyboardEvent): void {
        this.data.onKeyDown?.(event);
        if (this.fields !== undefined && this.handleFieldKey(view, event, this.fields)) return;

        if (event.key === "Escape") {
            this._snaped = undefined;
            this.handleCancel();
        } else if (event.key === "Enter" || event.key === " ") {
            // should cancel when enter or space keydown, and should not trigger HotKeyService
            event.preventDefault();
            event.stopImmediatePropagation();
            this._snaped = undefined;
            this.handleCancel();
        } else {
            this.handleNumericInput(view, event);
        }
    }

    /**
     * A typed offset on one axis, read the way the pointer last stood along it: the number is a
     * magnitude, and which way it goes is the pointer's — so a pair of offsets a readout shows
     * is a pair the user can type back in, and a lone number does not always land on the
     * positive side of the point it is measured from.
     *
     * `refPoint` is what the number is read as an offset from: `_snaped` is where the pointer
     * is, which is not necessarily the same point a handler draws its offsets from.
     */
    protected followSnapedSign(refPoint: XYZ, axis: XYZ, value: number): number {
        const offset = this._snaped?.point?.sub(refPoint).dot(axis);
        return offset !== undefined && offset < -Precision.Distance ? -value : value;
    }

    /**
     * The keys a step with dimension fields takes for them: a digit (or «-», «#») starts the
     * first field, Tab moves between them, Enter builds from what was typed and Escape takes the
     * typing back before it would cancel the step. Every one is claimed with `preventDefault` at
     * once — a browser that saw the digit would put it into its find bar (Firefox), and a Tab it
     * saw would move the focus off the viewport.
     *
     * True when the key was the fields'; false leaves it to the step as before.
     */
    private handleFieldKey(view: IView, event: KeyboardEvent, fields: DimensionFieldModel): boolean {
        this.fieldView = view;
        if (event.key === "Escape") {
            if (!fields.escape()) return false;
            event.preventDefault();
            return true;
        }
        if (event.key === "Tab") {
            event.preventDefault();
            this.applyFields(view);
            fields.next(event.shiftKey);
            return true;
        }
        if (event.key === "Enter" && fields.values().some((value) => value !== undefined)) {
            event.preventDefault();
            event.stopImmediatePropagation();
            fields.commit();
            return true;
        }
        if (!DIMENSION_FIELD_START_KEYS.includes(event.key)) return false;

        event.preventDefault();
        this._state = "inputing";
        fields.typeFirst(event.key);
        return true;
    }

    /**
     * Puts the typed values onto the pick: the point the pointer would place, moved so every
     * typed size holds, and the fields' readouts and places refreshed from it. With nothing
     * typed the pick is the pointer's own point; with nothing typed and no pointer yet there is
     * nothing to show.
     */
    private applyFields(view: IView): void {
        const fields = this.fields;
        if (fields === undefined) return;
        this.fieldView = view;
        const values = fields.values();
        const typed = values.some((value) => value !== undefined);
        // asked even with nothing typed: a field the user emptied hands its value back this way
        if (this.rawPoint === undefined && !typed) return;
        const point = fields.data.apply(this.rawPoint, values);

        this._snaped = { ...(this._snaped ?? { view, shapes: [], type: "input" }), point };
        fields.update(point, (world) => view.worldToScreen(world));
        if (!this.fieldsShown) {
            this.fieldsShown = true;
            PubSub.default.pub("showDimensionFields", view, fields);
        }
    }

    /** A field's text changed: the preview follows the number being typed. */
    private readonly followTypedValues = () => {
        if (this.fieldView === undefined) return;
        this.applyFields(this.fieldView);
        this.redrawPreview();
    };

    /** Enter in a field: the pick is where the typed values put it, and it says what was typed. */
    private readonly commitFields = (values: (number | undefined)[]) => {
        const view = this.fieldView;
        if (view === undefined || this.fields === undefined) return;
        const point = this.fields.data.apply(this.rawPoint, values);
        this._snaped = { ...(this._snaped ?? { view, shapes: [] }), point, type: "input", fields: values };
        this.handleSuccess();
    };

    /** A click while values are typed builds with them too, and says so the same way Enter does. */
    private recordTypedFields(): void {
        if (this.fields === undefined || this._snaped === undefined) return;
        const values = this.fields.values();
        if (values.some((value) => value !== undefined)) this._snaped.fields = values;
    }

    private handleNumericInput(view: IView, event: KeyboardEvent) {
        if (!["#", "-", "0", "1", "2", "3", "4", "5", "6", "7", "8", "9"].includes(event.key)) return;
        // The key is ours: without this Firefox's «search for text when you start typing» takes
        // the digit (and the ones after it) into its find bar, and the box never sees them.
        event.preventDefault();

        this._state = "inputing";
        PubSub.default.pub("showInput", event.key, (text: string) => {
            const error = this.inputError(text);
            if (error) return Result.err(error);

            // Annotated here, the one place the typed text is ever in hand, so that a handler's
            // own `getPointFromInput` need not carry the record through — and so that what the
            // result says was typed cannot drift from what this read.
            this._snaped = { ...this.getPointFromInput(view, text), input: parseDimensionInput(text) };
            this.handleSuccess();
            return Result.ok(text);
        });
    }

    protected abstract getPointFromInput(view: IView, text: string): SnapResult;
    protected abstract inputError(text: string): I18nKeys | undefined;
}
