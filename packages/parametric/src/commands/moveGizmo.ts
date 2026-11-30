// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    type AsyncController,
    distanceToSegment,
    I18n,
    type I18nKeys,
    type IDocument,
    type IView,
    Line,
    Matrix4,
    Plane,
    PubSub,
    Result,
    type ShapeMeshData,
    XYZ,
} from "@chili3d/core";
import { arrowMesh, ballMesh, perpendicularBasis, ringMesh, ringPoints } from "./manipulatorMeshes";
import { dragStep, signedAngleAbout, snapToStep, worldTurnAngles, worldTurnMatrix } from "./moveCopyMath";
import { PlacementPreviewHandler, type PlacementSource } from "./placementPreview";

/** World X/Y/Z angles in degrees, applied X first. */
export interface WorldTurn {
    readonly rx: number;
    readonly ry: number;
    readonly rz: number;
}

/**
 * A placement the manipulator drags: where its handles stand before the move, and the values
 * each handle writes. The command shows every write in its panel and redraws, so the handles
 * follow a typed value and the panel follows the hand.
 */
export interface DraggablePlacement extends PlacementSource {
    /** Where the arrows stand before the move (the selection's centre or the picked pivot). */
    pivot(): XYZ;
    /** Where the rings are centred before the move — on the picked axis when there is one. */
    turnCenter(): XYZ;
    /** The picked turn axis (world), or undefined for the world X/Y/Z rings. */
    pickedAxis(): Line | undefined;
    /** The translation so far, world millimetres. */
    offset(): XYZ;
    setOffset(offset: XYZ): void;
    worldTurn(): WorldTurn;
    setWorldTurn(turn: WorldTurn): void;
    axisAngle(): number;
    setAxisAngle(degrees: number): void;
}

export type ManipulatorHandle =
    | { readonly kind: "arrow"; readonly axis: number }
    | { readonly kind: "ring"; readonly axis: number | "picked" }
    | { readonly kind: "ball" };

const AXES = [XYZ.unitX, XYZ.unitY, XYZ.unitZ];
const AXIS_NAMES = ["X", "Y", "Z"];
/** X red, Y green, Z blue — the colours of the view cube and the grid axes. */
const AXIS_COLORS = [0xe53935, 0x43a047, 0x1e88e5];
const AXIS_HOVER_COLORS = [0xff8a80, 0xa5d6a7, 0x90caf9];
const PICKED_AXIS_COLOR = 0xfb8c00;
const PICKED_AXIS_HOVER_COLOR = 0xffcc80;
const BALL_COLOR = 0xeeeeee;
const BALL_HOVER_COLOR = 0xffeb3b;

/** On-screen sizes (px): long, thick arrows and rings — the 0.9.14 ones were hard to hit. */
const ARROW_PX = 120;
const RING_RADIUS = 0.68;
const SHAFT = 0.028;
const HEAD_RADIUS = 0.085;
const HEAD_LENGTH = 0.22;
const RING_TUBE = 0.022;
const BALL_RADIUS = 0.075;
/** How close (px) the pointer must come to a handle to take it. */
export const HANDLE_TOLERANCE = 14;
const DRAG_THRESHOLD_SQ = 9;

type Drag =
    | { kind: "arrow"; axis: number; start: XYZ; grab: number; origin: XYZ }
    | { kind: "ball"; plane: Plane; start: XYZ; grab: XYZ }
    | {
          kind: "ring";
          axis: number | "picked";
          direction: XYZ;
          center: XYZ;
          grab: XYZ;
          grabScreen: { x: number; y: number };
          tangent: { x: number; y: number } | undefined;
          radiusPx: number;
          startTurn: WorldTurn;
          startAngle: number;
      };

const round3 = (x: number) => Math.round(x * 1000) / 1000 + 0;
const fmt = (x: number) => String(Math.round(x * 100) / 100 + 0);

/**
 * Move/Copy's on-screen manipulator (Fusion's Move): three axis arrows to slide along X/Y/Z,
 * three rings to turn about X/Y/Z through the pivot — or one ring about a picked axis — and a
 * ball in the middle to slide in the world plane that faces the screen most. A drag lands on a
 * step (1 mm / 5°; Shift 10 mm / 15°, Alt 0.1 mm / 1°), shows its value beside the pointer,
 * and a number typed while a handle is under the pointer (or was the last one dragged), then
 * Enter, sets that handle's value exactly.
 */
export class MoveGizmoHandler extends PlacementPreviewHandler {
    private _ids: number[] = [];
    private _hover: ManipulatorHandle | undefined;
    private _last: ManipulatorHandle | undefined;
    private _down: { x: number; y: number } | undefined;
    private _drag: Drag | undefined;
    private _size = 40;

    constructor(
        document: IDocument,
        controller: AsyncController,
        private readonly placement: DraggablePlacement,
    ) {
        super(document, controller, placement);
        // the base draws the preview from its constructor, before this class's fields exist:
        // the handles go up now that they do
        this.refreshHandle(document.application.activeView);
    }

    /** The handle being hovered, else the one dragged last — what a typed number sets. */
    get activeHandle(): ManipulatorHandle | undefined {
        return this._hover ?? this._last;
    }

    private origin(): XYZ {
        return this.placement.pivot().add(this.placement.offset());
    }

    private ringCenter(): XYZ {
        return this.placement.turnCenter().add(this.placement.offset());
    }

    private rings(): { axis: number | "picked"; direction: XYZ }[] {
        const picked = this.placement.pickedAxis();
        if (picked !== undefined) return [{ axis: "picked", direction: picked.direction }];
        return AXES.map((direction, axis) => ({ axis, direction }));
    }

    /** The world length that shows as `ARROW_PX` pixels at the manipulator's centre. */
    private measure(view: IView): number | undefined {
        const anchor = this.origin();
        // a step across the screen at the anchor's depth: `view.up()` is the world up (Z),
        // which in a perspective view runs toward the camera and measures nothing useful
        const toward = view.direction().normalize() ?? XYZ.unitZ;
        const side = toward.cross(view.up()).normalize() ?? perpendicularBasis(toward)[0];
        const a = view.worldToScreen(anchor);
        const b = view.worldToScreen(anchor.add(side.multiply(100)));
        const pxPerUnit = Math.hypot(a.x - b.x, a.y - b.y) / 100;
        return pxPerUnit > 1e-6 ? ARROW_PX / pxPerUnit : undefined;
    }

    // ------------------------------------------------------------------ Hit testing

    /** The handle under the pointer, nearest first, or undefined. */
    handleAt(view: IView, x: number, y: number): ManipulatorHandle | undefined {
        // hit-test at the size the handles have at this zoom
        const size = this.measure(view);
        if (size !== undefined) this._size = size;
        let best: { handle: ManipulatorHandle; d: number } | undefined;
        const consider = (handle: ManipulatorHandle, d: number) => {
            if (d <= HANDLE_TOLERANCE && (best === undefined || d < best.d)) best = { handle, d };
        };
        const origin = this.origin();
        const o = view.worldToScreen(origin);
        const ballPx = BALL_RADIUS * ARROW_PX;
        consider({ kind: "ball" }, Math.max(0, Math.hypot(x - o.x, y - o.y) - ballPx));
        for (let axis = 0; axis < 3; axis++) {
            const start = view.worldToScreen(origin.add(AXES[axis].multiply(this._size * 0.15)));
            const end = view.worldToScreen(origin.add(AXES[axis].multiply(this._size)));
            consider({ kind: "arrow", axis }, distanceToSegment(x, y, start, end));
        }
        const center = this.ringCenter();
        for (const ring of this.rings()) {
            const points = ringPoints(center, ring.direction, this._size * RING_RADIUS).map((p) =>
                view.worldToScreen(p),
            );
            let d = Number.POSITIVE_INFINITY;
            for (let i = 0; i + 1 < points.length; i++)
                d = Math.min(d, distanceToSegment(x, y, points[i], points[i + 1]));
            consider({ kind: "ring", axis: ring.axis }, d);
        }
        return (best as { handle: ManipulatorHandle } | undefined)?.handle;
    }

    // ------------------------------------------------------------------ Drawing

    private isActive(handle: ManipulatorHandle): boolean {
        const drag = this._drag;
        const dragged =
            drag !== undefined &&
            drag.kind === handle.kind &&
            (handle.kind === "ball" ||
                (drag as { axis: unknown }).axis === (handle as { axis: unknown }).axis);
        return dragged || sameHandle(this._hover, handle);
    }

    /** The manipulator's meshes at the current values, `size` world units across. */
    handleMeshes(): ShapeMeshData[] {
        const size = this._size;
        const origin = this.origin();
        const meshes: ShapeMeshData[] = [];
        for (let axis = 0; axis < 3; axis++) {
            const active = this.isActive({ kind: "arrow", axis });
            const color = active ? AXIS_HOVER_COLORS[axis] : AXIS_COLORS[axis];
            const start = origin.add(AXES[axis].multiply(size * 0.12));
            meshes.push(
                arrowMesh(
                    start,
                    AXES[axis],
                    size * 0.88,
                    size * SHAFT,
                    size * HEAD_RADIUS,
                    size * HEAD_LENGTH,
                    color,
                ),
            );
        }
        const center = this.ringCenter();
        const picked = this.placement.pickedAxis();
        for (const ring of this.rings()) {
            const active = this.isActive({ kind: "ring", axis: ring.axis });
            const color =
                ring.axis === "picked"
                    ? active
                        ? PICKED_AXIS_HOVER_COLOR
                        : PICKED_AXIS_COLOR
                    : active
                      ? AXIS_HOVER_COLORS[ring.axis]
                      : AXIS_COLORS[ring.axis];
            meshes.push(ringMesh(center, ring.direction, size * RING_RADIUS, size * RING_TUBE, color));
        }
        if (picked !== undefined) {
            // the picked axis itself, as a thin rod through the ring, so it reads as "turns about this"
            const rodStart = center.sub(picked.direction.multiply(size * 1.2));
            meshes.push(
                arrowMesh(
                    rodStart,
                    picked.direction,
                    size * 2.4,
                    size * 0.008,
                    size * 0.03,
                    size * 0.1,
                    PICKED_AXIS_COLOR,
                ),
            );
        }
        const ballActive = this.isActive({ kind: "ball" });
        meshes.push(ballMesh(origin, size * BALL_RADIUS, ballActive ? BALL_HOVER_COLOR : BALL_COLOR));
        return meshes;
    }

    protected override refreshHandle(view?: IView): void {
        if (this.placement === undefined || this._ids === undefined) return;
        const v = view ?? this.document.application.activeView;
        if (v !== undefined) {
            const size = this.measure(v);
            if (size !== undefined) this._size = size;
        }
        this.removeHandle();
        const context = this.document.visual.context;
        for (const mesh of this.handleMeshes()) {
            this._ids.push(context.displayMesh([mesh], { meshOpacity: 1, onTop: true }));
        }
        this.document.visual.update();
    }

    protected override removeHandle(): void {
        if (this._ids === undefined) return;
        for (const id of this._ids) this.document.visual.context.removeMesh(id);
        this._ids = [];
    }

    // ------------------------------------------------------------------ The gesture

    override pointerMove(view: IView, event: PointerEvent): void {
        if (this._down !== undefined && this._drag === undefined) {
            const dx = event.offsetX - this._down.x;
            const dy = event.offsetY - this._down.y;
            if (dx * dx + dy * dy > DRAG_THRESHOLD_SQ) this.beginDrag(view, this._down.x, this._down.y);
        }
        if (this._drag !== undefined) {
            this.updateDrag(view, event);
            return;
        }
        const hover = this.handleAt(view, event.offsetX, event.offsetY);
        if (!sameHandle(hover, this._hover)) {
            this._hover = hover;
            this.refreshHandle(view);
            if (hover !== undefined)
                PubSub.default.pub("showFloatTip", { level: "info", msg: this.hoverText(hover) });
            else PubSub.default.pub("clearFloatTip");
        }
    }

    override pointerDown(view: IView, event: PointerEvent): void {
        if (!event.isPrimary || (event.pointerType === "mouse" && event.button !== 0)) return;
        this._hover = this.handleAt(view, event.offsetX, event.offsetY);
        this._down = this._hover === undefined ? undefined : { x: event.offsetX, y: event.offsetY };
    }

    override pointerUp(view: IView, _event: PointerEvent): void {
        const dragged = this._drag !== undefined;
        this._down = undefined;
        this._drag = undefined;
        if (dragged) {
            PubSub.default.pub("clearFloatTip");
            this.refreshHandle(view);
        }
    }

    mouseWheel(view: IView, _event: WheelEvent): void {
        // the handles keep their size on screen as the view zooms
        this.refreshHandle(view);
    }

    /** Starts dragging the handle under (`x`, `y`); public for the tests. */
    beginDrag(view: IView, x: number, y: number): void {
        const handle = this.handleAt(view, x, y);
        if (handle === undefined) return;
        this._last = handle;
        const start = this.placement.offset();
        if (handle.kind === "arrow") {
            const origin = this.origin();
            this._drag = {
                kind: "arrow",
                axis: handle.axis,
                start,
                origin,
                grab: this.alongAxis(view, x, y, handle.axis, origin),
            };
        } else if (handle.kind === "ball") {
            const toward = view.direction();
            const n = [Math.abs(toward.x), Math.abs(toward.y), Math.abs(toward.z)];
            const k = n.indexOf(Math.max(...n));
            const plane = new Plane({ origin: this.origin(), normal: AXES[k], xvec: AXES[(k + 1) % 3] });
            const grab = plane.intersectRay(view.rayAt(x, y));
            if (grab !== undefined) this._drag = { kind: "ball", plane, start, grab };
        } else {
            this._drag = this.ringDrag(view, x, y, handle.axis);
        }
        this.refreshHandle(view);
    }

    private ringDrag(view: IView, x: number, y: number, axis: number | "picked"): Drag {
        const direction = axis === "picked" ? this.placement.pickedAxis()!.direction : AXES[axis];
        const center = this.ringCenter();
        const radius = this._size * RING_RADIUS;
        const plane = new Plane({
            origin: center,
            normal: direction,
            xvec: perpendicularBasis(direction)[0],
        });
        const onPlane = plane.intersectRay(view.rayAt(x, y));
        // the grab on the ring: where the ray meets the ring's plane, else the nearest ring point
        const grab =
            onPlane ??
            ringPoints(center, direction, radius).reduce((best, p) => {
                const s = view.worldToScreen(p);
                const b = view.worldToScreen(best);
                return Math.hypot(s.x - x, s.y - y) < Math.hypot(b.x - x, b.y - y) ? p : best;
            });
        // seen edge-on, the plane gives no usable angle: then the drag runs along the ring's
        // on-screen tangent at the grab, one ring radius of travel per radian
        const edgeOn = Math.abs(view.direction().normalize()!.dot(direction)) < 0.2;
        let tangent: { x: number; y: number } | undefined;
        const c = view.worldToScreen(center);
        const g = view.worldToScreen(grab);
        if (edgeOn) {
            const along = direction.cross(grab.sub(center)).normalize();
            if (along !== undefined) {
                const t = view.worldToScreen(grab.add(along.multiply(radius * 0.1)));
                const len = Math.hypot(t.x - g.x, t.y - g.y);
                if (len > 1e-6) tangent = { x: (t.x - g.x) / len, y: (t.y - g.y) / len };
            }
        }
        const r = view.worldToScreen(
            center.add(perpendicularBasis(view.direction().normalize()!)[0].multiply(radius)),
        );
        return {
            kind: "ring",
            axis,
            direction,
            center,
            grab,
            grabScreen: { x, y },
            tangent,
            radiusPx: Math.max(1, Math.hypot(r.x - c.x, r.y - c.y)),
            startTurn: this.placement.worldTurn(),
            startAngle: this.placement.axisAngle(),
        };
    }

    private alongAxis(view: IView, x: number, y: number, axis: number, origin: XYZ): number {
        const ray = view.rayAt(x, y);
        const line = new Line({ point: origin, direction: AXES[axis] });
        return line.nearestTo(ray.toLine()).sub(origin).dot(AXES[axis]);
    }

    /** Follows the pointer; public for the tests. */
    updateDrag(
        view: IView,
        event: { offsetX: number; offsetY: number; shiftKey: boolean; altKey: boolean },
    ): void {
        const drag = this._drag;
        if (drag === undefined) return;
        if (drag.kind === "ring") {
            this.updateRing(view, drag, event);
            return;
        }
        const step = dragStep("move", event);
        let offset: XYZ;
        if (drag.kind === "arrow") {
            const along =
                this.alongAxis(view, event.offsetX, event.offsetY, drag.axis, drag.origin) - drag.grab;
            const values = [drag.start.x, drag.start.y, drag.start.z];
            values[drag.axis] = snapToStep(values[drag.axis] + along, step);
            offset = new XYZ({ x: values[0], y: values[1], z: values[2] });
        } else {
            const at = drag.plane.intersectRay(view.rayAt(event.offsetX, event.offsetY));
            if (at === undefined) return;
            const d = at.sub(drag.grab);
            offset = new XYZ({
                x: snapToStep(drag.start.x + d.x, step),
                y: snapToStep(drag.start.y + d.y, step),
                z: snapToStep(drag.start.z + d.z, step),
            });
        }
        this.placement.setOffset(offset);
        this.tip(
            this.dragText(drag.kind === "arrow" ? { kind: "arrow", axis: drag.axis } : { kind: "ball" }),
        );
    }

    private updateRing(
        view: IView,
        drag: Extract<Drag, { kind: "ring" }>,
        event: { offsetX: number; offsetY: number; shiftKey: boolean; altKey: boolean },
    ): void {
        let delta: number | undefined;
        if (drag.tangent !== undefined) {
            const moved =
                (event.offsetX - drag.grabScreen.x) * drag.tangent.x +
                (event.offsetY - drag.grabScreen.y) * drag.tangent.y;
            delta = ((moved / drag.radiusPx) * 180) / Math.PI;
        } else {
            const plane = new Plane({
                origin: drag.center,
                normal: drag.direction,
                xvec: perpendicularBasis(drag.direction)[0],
            });
            const at = plane.intersectRay(view.rayAt(event.offsetX, event.offsetY));
            if (at !== undefined) delta = signedAngleAbout(drag.center, drag.direction, drag.grab, at);
        }
        if (delta === undefined) return;
        const step = dragStep("turn", event);
        if (drag.axis === "picked") {
            this.placement.setAxisAngle(snapToStep(drag.startAngle + delta, step));
        } else {
            const { rx, ry, rz } = drag.startTurn;
            const turned = worldTurnMatrix(rx, ry, rz, XYZ.zero).multiply(
                Matrix4.fromAxisRad(XYZ.zero, AXES[drag.axis], (snapToStep(delta, step) * Math.PI) / 180),
            );
            this.placement.setWorldTurn(worldTurnAngles(turned));
        }
        this.tip(this.dragText({ kind: "ring", axis: drag.axis }));
    }

    // ------------------------------------------------------------------ Values and text

    /** The value a handle sets, as the panel shows it. */
    handleValue(handle: ManipulatorHandle): number | undefined {
        if (handle.kind === "arrow") {
            const o = this.placement.offset();
            return [o.x, o.y, o.z][handle.axis];
        }
        if (handle.kind === "ring") {
            if (handle.axis === "picked") return this.placement.axisAngle();
            const t = this.placement.worldTurn();
            return [t.rx, t.ry, t.rz][handle.axis];
        }
        return undefined;
    }

    /** Sets a handle's value exactly — the typed-number path. */
    setHandleValue(handle: ManipulatorHandle, value: number): boolean {
        if (!Number.isFinite(value)) return false;
        if (handle.kind === "arrow") {
            const o = this.placement.offset();
            const values = [o.x, o.y, o.z];
            values[handle.axis] = round3(value);
            this.placement.setOffset(new XYZ({ x: values[0], y: values[1], z: values[2] }));
            return true;
        }
        if (handle.kind === "ring") {
            if (handle.axis === "picked") {
                this.placement.setAxisAngle(round3(value));
                return true;
            }
            const t = this.placement.worldTurn();
            const values = [t.rx, t.ry, t.rz];
            values[handle.axis] = round3(value);
            this.placement.setWorldTurn({ rx: values[0], ry: values[1], rz: values[2] });
            return true;
        }
        return false;
    }

    private label(handle: ManipulatorHandle): string {
        if (handle.kind === "ball") return I18n.translate("prompt.moveCopy.ball");
        if (handle.kind === "arrow")
            return I18n.translate("prompt.moveCopy.arrow{0}", AXIS_NAMES[handle.axis]);
        if (handle.axis === "picked") return I18n.translate("prompt.moveCopy.ringPicked");
        return I18n.translate("prompt.moveCopy.ring{0}", AXIS_NAMES[handle.axis]);
    }

    private dragText(handle: ManipulatorHandle): string {
        if (handle.kind === "ball") {
            const o = this.placement.offset();
            return `ΔX ${fmt(o.x)}  ΔY ${fmt(o.y)}  ΔZ ${fmt(o.z)} ${I18n.translate("unit.mm")}`;
        }
        const value = this.handleValue(handle) ?? 0;
        const unit = handle.kind === "arrow" ? ` ${I18n.translate("unit.mm")}` : "°";
        return `${this.label(handle)}: ${fmt(value)}${unit}`;
    }

    private hoverText(handle: ManipulatorHandle): string {
        const hint = handle.kind === "ball" ? "" : `  ·  ${I18n.translate("prompt.typeValue")}`;
        return `${this.dragText(handle)}${hint}`;
    }

    private tip(text: string): void {
        PubSub.default.pub("showFloatTip", {
            level: "info",
            msg: `${text}  ·  ${I18n.translate("prompt.moveCopy.steps")}`,
        });
    }

    override keyDown(view: IView, event: KeyboardEvent): void {
        if (event.key !== "Escape" && event.key !== "Enter" && event.key !== " ") {
            this.handleNumericInput(event);
            return;
        }
        super.keyDown(view, event);
    }

    private handleNumericInput(event: KeyboardEvent): void {
        if (!["-", ".", "0", "1", "2", "3", "4", "5", "6", "7", "8", "9"].includes(event.key)) return;
        const handle = this.activeHandle;
        if (handle === undefined || handle.kind === "ball") return;
        // the box opens holding this key and takes the focus at once: left to the browser, the
        // key would land in it a second time («25» became «225»)
        event.preventDefault();
        this._last = handle;
        PubSub.default.pub("showInput", event.key, (text: string) => {
            const value = Number(text.replace(",", "."));
            if (text.trim() === "" || !this.setHandleValue(handle, value)) {
                return Result.err("error.input.invalidNumber" as I18nKeys);
            }
            return Result.ok(text);
        });
    }

    protected override onCleanupStart(): void {
        PubSub.default.pub("clearFloatTip");
    }
}

function sameHandle(a: ManipulatorHandle | undefined, b: ManipulatorHandle | undefined): boolean {
    if (a === undefined || b === undefined) return a === b;
    if (a.kind !== b.kind) return false;
    return a.kind === "ball" || (a as { axis: unknown }).axis === (b as { axis: unknown }).axis;
}
