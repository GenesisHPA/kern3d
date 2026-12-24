// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { AsyncController, PubSub, XYZ } from "../src";
import { SnapLengthAtAxisHandler } from "../src/snap/handlers/lengthSnapEventHandler";
import { PointSnapEventHandler } from "../src/snap/handlers/pointSnapEventHandler";
import { createHandlerMockView, createPointerEvent, TestDocument } from "../test-utils";

/** The bars the command panel was asked to show and to clear while `run` ran. */
function watchBars(run: (bars: { shown: AsyncController[]; cleared: number }) => void): {
    shown: AsyncController[];
    cleared: number;
} {
    const bars = { shown: [] as AsyncController[], cleared: 0 };
    const show = (controller: AsyncController) => bars.shown.push(controller);
    const clear = () => bars.cleared++;
    PubSub.default.sub("showConfirmControl", show);
    PubSub.default.sub("clearConfirmControl", clear);
    try {
        run(bars);
    } finally {
        PubSub.default.remove("showConfirmControl", show);
        PubSub.default.remove("clearConfirmControl", clear);
    }
    return bars;
}

describe("OK on the command panel while a size is picked", () => {
    test("a length step offers OK once it has a pick, and OK builds the last pick after the pointer left", () => {
        const controller = new AsyncController();
        let done = false;
        controller.onCompleted(() => (done = true));
        const handler = new SnapLengthAtAxisHandler(new TestDocument(), controller, {
            point: XYZ.zero,
            direction: XYZ.unitX,
            featurePoints: [{ point: new XYZ({ x: -300, y: -100, z: 0 }), prompt: "test" }],
        });
        const view = createHandlerMockView();
        const bars = watchBars((live) => {
            handler.pointerMove(view, createPointerEvent());
            expect(handler.snaped?.point).toBeDefined();
            const picked = handler.snaped!.point!;
            // the pointer goes to the panel: the view loses its pick
            handler.pointerOut(view, createPointerEvent());
            expect(handler.snaped).toBeUndefined();
            expect(done).toBe(false);
            expect(live.shown).toHaveLength(1);
            live.shown[0].success();
            expect(handler.snaped?.point).toEqual(picked);
        });
        expect(bars.shown).toHaveLength(1);
        expect(done).toBe(true);
        expect(bars.cleared).toBe(1);
        controller.dispose();
    });

    test("Cancel on the bar cancels the step", () => {
        const controller = new AsyncController();
        let cancelled = false;
        controller.onCancelled(() => (cancelled = true));
        const handler = new SnapLengthAtAxisHandler(new TestDocument(), controller, {
            point: XYZ.zero,
            direction: XYZ.unitX,
            featurePoints: [{ point: new XYZ({ x: -300, y: -100, z: 0 }), prompt: "test" }],
        });
        const bars = watchBars(() => handler.pointerMove(createHandlerMockView(), createPointerEvent()));
        bars.shown[0].cancel();
        expect(cancelled).toBe(true);
        controller.dispose();
    });

    test("a free point pick offers no OK: it would place a point the pointer only passed over", () => {
        const controller = new AsyncController();
        const handler = new PointSnapEventHandler(new TestDocument(), controller, {
            featurePoints: [{ point: new XYZ({ x: -300, y: -100, z: 0 }), prompt: "test" }],
        });
        const bars = watchBars(() => handler.pointerMove(createHandlerMockView(), createPointerEvent()));
        expect(handler.snaped).toBeDefined();
        expect(bars.shown).toHaveLength(0);
        controller.dispose();
    });
});
