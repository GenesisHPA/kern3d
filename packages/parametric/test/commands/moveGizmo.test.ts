// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { AsyncController, type IView, Line, Matrix4, PubSub, Ray, XY, XYZ } from "@chili3d/core";
import {
    createHandlerMockView,
    createMockVisualWithDocument,
    createPointerEvent,
    TestDocument,
} from "@chili3d/core/test-utils";
import { afterEach, beforeEach, describe, expect, test } from "@rstest/core";
import { MoveCopyCommand } from "../../src/commands/moveCopyCommand";
import { type DraggablePlacement, MoveGizmoHandler, type WorldTurn } from "../../src/commands/moveGizmo";

/** Looking straight down −Z, 2 px per mm, the origin at (400, 300), +Y up the screen. */
function topView(doc: TestDocument): IView {
    return createHandlerMockView({
        document: doc,
        direction: () => XYZ.unitZ.reverse(),
        up: () => XYZ.unitY,
        worldToScreen: (p: XYZ) => new XY({ x: 400 + 2 * p.x, y: 300 - 2 * p.y }),
        rayAt: (x: number, y: number) =>
            new Ray({
                point: new XYZ({ x: (x - 400) / 2, y: (300 - y) / 2, z: 500 }),
                direction: XYZ.unitZ.reverse(),
            }),
    });
}

/** The placement a Move/Copy command is to the manipulator, minus the document. */
class FakePlacement implements DraggablePlacement {
    readonly models = [];
    readonly isClone = false;
    move = XYZ.zero;
    turn: WorldTurn = { rx: 0, ry: 0, rz: 0 };
    angle = 0;
    axis: Line | undefined;
    transform(): Matrix4 {
        return Matrix4.identity();
    }
    pivot(): XYZ {
        return XYZ.zero;
    }
    turnCenter(): XYZ {
        return this.axis?.point ?? XYZ.zero;
    }
    pickedAxis(): Line | undefined {
        return this.axis;
    }
    offset(): XYZ {
        return this.move;
    }
    setOffset(offset: XYZ): void {
        this.move = offset;
    }
    worldTurn(): WorldTurn {
        return this.turn;
    }
    setWorldTurn(turn: WorldTurn): void {
        this.turn = turn;
    }
    axisAngle(): number {
        return this.angle;
    }
    setAxisAngle(degrees: number): void {
        this.angle = degrees;
    }
}

// 120 px arrows at 2 px/mm: the arrows are 60 mm long, the rings 0.68 × 60 = 40.8 mm across
const RING = 40.8;
type At = { offsetX: number; offsetY: number };
const screenOf = (x: number, y: number): At => ({ offsetX: 400 + 2 * x, offsetY: 300 - 2 * y });
const onRing = (degrees: number, cx = 0): At => {
    const t = (degrees * Math.PI) / 180;
    return screenOf(cx + RING * Math.cos(t), RING * Math.sin(t));
};
const key = (k: string) => ({ key: k, preventDefault() {}, stopImmediatePropagation() {} }) as KeyboardEvent;

describe("Move/Copy manipulator", () => {
    let doc: TestDocument;
    let controller: AsyncController;
    let placement: FakePlacement;
    let handler: MoveGizmoHandler;
    let view: IView;

    beforeEach(() => {
        doc = new TestDocument();
        doc.visual = createMockVisualWithDocument(doc);
        controller = new AsyncController();
        placement = new FakePlacement();
        handler = new MoveGizmoHandler(doc, controller, placement);
        view = topView(doc);
    });

    afterEach(() => {
        handler.dispose();
        controller.dispose();
    });

    function drag(from: At, to: At, shiftKey = false) {
        handler.pointerDown(view, createPointerEvent(from));
        handler.pointerMove(view, createPointerEvent({ ...to, shiftKey }));
        handler.pointerUp(view, createPointerEvent(to));
    }

    const at = (p: At) => handler.handleAt(view, p.offsetX, p.offsetY);

    test("the arrows, the rings and the centre ball are each under the pointer where drawn", () => {
        expect(at(screenOf(50, 0))).toEqual({ kind: "arrow", axis: 0 });
        expect(at(screenOf(0, 50))).toEqual({ kind: "arrow", axis: 1 });
        expect(at(onRing(135))).toEqual({ kind: "ring", axis: 2 });
        expect(at(screenOf(0, 0))).toEqual({ kind: "ball" });
        expect(at(screenOf(-100, -100))).toBeUndefined();
        // a generous grab: 12 px off the X arrow's axis still takes it
        expect(handler.handleAt(view, 400 + 100, 300 + 12)).toEqual({ kind: "arrow", axis: 0 });
    });

    test("dragging the X arrow slides along X on whole millimetres; Shift on tens", () => {
        drag(screenOf(50, 0), screenOf(50 + 12.4, 3));
        expect(placement.move.x).toBe(12);
        expect(placement.move.y).toBe(0);
        // the arrows ride the move: the X arrow now starts 12 mm further on
        drag(screenOf(62, 0), screenOf(62 + 4, 0), true);
        expect(placement.move.x).toBe(20);
    });

    test("dragging the Z ring turns about Z in 5° steps, counter-clockwise positive", () => {
        drag(onRing(135), onRing(135 + 31));
        expect(placement.turn.rz).toBeCloseTo(30, 6);
        expect(placement.turn.rx).toBeCloseTo(0, 6);
        drag(onRing(166), onRing(166 - 47));
        expect(placement.turn.rz).toBeCloseTo(-15, 6);
    });

    test("a number typed over a handle sets that value exactly", () => {
        const inputs: ((text: string) => unknown)[] = [];
        const original = PubSub.default.pub;
        PubSub.default.pub = ((...args: unknown[]) => {
            if (args[0] === "showInput") inputs.push(args[2] as (text: string) => unknown);
        }) as typeof PubSub.default.pub;
        try {
            handler.pointerMove(view, createPointerEvent(onRing(135)));
            handler.keyDown(view, key("4"));
            expect(inputs).toHaveLength(1);
            inputs[0]("45");
            expect(placement.turn.rz).toBe(45);
            handler.pointerMove(view, createPointerEvent(screenOf(50, 0)));
            handler.keyDown(view, key("-"));
            expect(inputs).toHaveLength(2);
            inputs[1]("-7,5");
            expect(placement.move.x).toBe(-7.5);
        } finally {
            PubSub.default.pub = original;
        }
    });

    test("the digit that opens the box is claimed, so the box does not get it a second time", () => {
        const original = PubSub.default.pub;
        PubSub.default.pub = (() => {}) as typeof PubSub.default.pub;
        try {
            handler.pointerMove(view, createPointerEvent(screenOf(50, 0)));
            const prevented = rs.fn();
            handler.keyDown(view, { ...key("2"), preventDefault: prevented } as KeyboardEvent);
            expect(prevented).toHaveBeenCalledTimes(1);
        } finally {
            PubSub.default.pub = original;
        }
    });

    test("with a picked axis there is one ring, about that axis, and it writes the axis angle", () => {
        placement.axis = new Line({ point: new XYZ({ x: 100, y: 0, z: 0 }), direction: XYZ.unitZ });
        expect(at(onRing(45, 100))).toEqual({ kind: "ring", axis: "picked" });
        // the world rings are gone
        expect(at(onRing(135))).toBeUndefined();
        drag(onRing(45, 100), onRing(45 + 92, 100));
        expect(placement.angle).toBe(90);
        expect(placement.turn).toEqual({ rx: 0, ry: 0, rz: 0 });
    });
});

describe("Move/Copy command ↔ manipulator", () => {
    test("the manipulator's writes are the panel's fields", () => {
        const command = new MoveCopyCommand();
        command.setOffset(new XYZ({ x: 1.23456, y: -2, z: 0 }));
        expect([command.dx, command.dy, command.dz]).toEqual([1.235, -2, 0]);
        command.setWorldTurn({ rx: 90, ry: 0, rz: 44.99999999 });
        expect([command.rx, command.ry, command.rz]).toEqual([90, 0, 45]);
        command.setAxisAngle(30);
        expect(command.angle).toBe(30);
    });

    test("a new run starts the axis angle from zero too", () => {
        const command = new MoveCopyCommand();
        command.angle = 30;
        command.resetRelativeValues();
        expect(command.angle).toBe(0);
    });
});
