// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { AsyncController, PubSub, XYZ } from "../src";
import {
    DIMENSION_FIELD_OFFSET,
    DimensionFieldModel,
    type DimensionFieldsData,
    fieldText,
    parseFieldText,
} from "../src/snap/dimensionFields";
import { PointSnapEventHandler } from "../src/snap/handlers/pointSnapEventHandler";
import { createHandlerMockView, TestDocument } from "../test-utils";

/**
 * A stand-in for a rectangle from the origin: the width is the point's x, the height its y,
 * and a typed one replaces the pointer's.
 */
const boxFields: DimensionFieldsData = {
    fields: [
        { label: "↔", measurement: "length" },
        { label: "↕", measurement: "length" },
    ],
    hint: "prompt.fields.rectangle",
    read: (point) => [
        {
            value: point.x,
            anchor: new XYZ({ x: point.x / 2, y: 0, z: 0 }),
            side: new XYZ({ x: 0, y: -1, z: 0 }),
        },
        { value: point.y, anchor: new XYZ({ x: point.x, y: point.y / 2, z: 0 }) },
    ],
    apply: (point, values) => new XYZ({ x: values[0] ?? point?.x ?? 0, y: values[1] ?? point?.y ?? 0, z: 0 }),
};

const key = (k: string, extra: Partial<KeyboardEvent> = {}) => {
    const event = { key: k, prevented: false, preventDefault() {}, stopImmediatePropagation() {}, ...extra };
    event.preventDefault = () => {
        event.prevented = true;
    };
    return event as unknown as KeyboardEvent & { prevented: boolean };
};

describe("DimensionFieldModel", () => {
    const toScreen = (point: XYZ) => ({ x: point.x * 10, y: point.y * 10 });

    test("readouts follow the pointer until a field is typed, then that one holds", () => {
        const model = new DimensionFieldModel(boxFields);
        model.update(new XYZ({ x: 12.345, y: 4, z: 0 }), toScreen);
        expect(model.states.map((s) => s.text)).toEqual(["12.35", "4"]);
        expect(model.states.every((s) => !s.locked)).toBe(true);

        model.typeFirst("3");
        model.update(new XYZ({ x: 50, y: 7, z: 0 }), toScreen);
        expect(model.states[0]).toMatchObject({ text: "3", locked: true });
        expect(model.states[1]).toMatchObject({ text: "7", locked: false });
        expect(model.values()).toEqual([3, undefined]);
    });

    test("an emptied field goes back to the pointer", () => {
        const model = new DimensionFieldModel(boxFields);
        model.setText(1, "8");
        expect(model.states[1].locked).toBe(true);
        model.setText(1, "");
        expect(model.states[1].locked).toBe(false);
        expect(model.values()).toEqual([undefined, undefined]);
    });

    test("the first digit goes into the first field and continues there; Tab selects", () => {
        const model = new DimensionFieldModel(boxFields);
        model.typeFirst("-");
        expect(model.active).toBe(0);
        expect(model.selectOnFocus).toBe(false);
        model.next();
        expect(model.active).toBe(1);
        expect(model.selectOnFocus).toBe(true);
    });

    test("Tab rounds the fields both ways", () => {
        const model = new DimensionFieldModel(boxFields);
        model.next();
        expect(model.active).toBe(0);
        model.next();
        expect(model.active).toBe(1);
        model.next();
        expect(model.active).toBe(0);
        model.next(true);
        expect(model.active).toBe(1);
        model.next(true);
        expect(model.active).toBe(0);
    });

    test("Enter hands over the typed values, undefined where the pointer decides", () => {
        const commits: (number | undefined)[][] = [];
        const model = new DimensionFieldModel(boxFields, { onCommit: (values) => commits.push(values) });
        model.update(new XYZ({ x: 9, y: 9, z: 0 }), toScreen);
        model.setText(1, "25.5");
        expect(model.commit()).toBe(true);
        expect(commits).toEqual([[undefined, 25.5]]);
    });

    test("a field holding no number keeps Enter from building and says so", () => {
        const onCommit = rs.fn((_values: (number | undefined)[]) => {});
        const model = new DimensionFieldModel(boxFields, { onCommit });
        model.setText(0, "1-");
        expect(model.commit()).toBe(false);
        expect(onCommit).not.toHaveBeenCalled();
        expect(model.error).toEqual({ index: 0, message: "error.input.invalidNumber" });
        model.setText(0, "12");
        expect(model.error).toBeUndefined();
    });

    test("Escape takes the typing back first, and reports nothing to take back after", () => {
        const model = new DimensionFieldModel(boxFields);
        model.typeFirst("4");
        expect(model.escape()).toBe(true);
        expect(model.active).toBe(-1);
        expect(model.states.every((s) => !s.locked)).toBe(true);
        expect(model.escape()).toBe(false);
    });

    test("a field is drawn off its anchor along its side", () => {
        const model = new DimensionFieldModel(boxFields);
        model.update(new XYZ({ x: 4, y: 2, z: 0 }), toScreen);
        // width anchor (2, 0) → (20, 0) px, pushed down (−y) by the offset
        expect(model.states[0].screen).toEqual({ x: 20, y: -DIMENSION_FIELD_OFFSET });
        expect(model.states[0].screenSide).toEqual({ x: 0, y: -1 });
        // no side: drawn on the anchor itself
        expect(model.states[1].screen).toEqual({ x: 40, y: 10 });
        expect(model.states[1].screenSide).toBeUndefined();
    });

    test("listeners hear every change", () => {
        const model = new DimensionFieldModel(boxFields);
        const heard = rs.fn(() => {});
        const off = model.onChange(heard);
        model.typeFirst("1");
        model.next();
        expect(heard.mock.calls.length).toBeGreaterThanOrEqual(2);
        off();
        heard.mockClear();
        model.next();
        expect(heard).not.toHaveBeenCalled();
    });

    test.each([
        { text: "12.5", value: 12.5 },
        { text: " -3 ", value: -3 },
        { text: "#7", value: 7 },
        { text: "", value: Number.NaN },
        { text: "abc", value: Number.NaN },
    ])("reads «$text» as $value", ({ text, value }) => {
        expect(parseFieldText(text)).toBe(value);
    });

    test("a count is written whole, an angle to a place", () => {
        expect(fieldText({ label: "N", measurement: "count" }, 5.6)).toBe("6");
        expect(fieldText({ label: "∠", measurement: "angle" }, 30.04)).toBe("30");
        expect(fieldText({ label: "", measurement: "length" }, 10.126)).toBe("10.13");
    });
});

describe("a point step with dimension fields", () => {
    let document: TestDocument;
    let controller: AsyncController;
    let shown: DimensionFieldModel | undefined;
    const show = (_view: unknown, model: DimensionFieldModel) => {
        shown = model;
    };
    const showInput = rs.fn(() => {});

    beforeEach(() => {
        document = new TestDocument();
        controller = new AsyncController();
        shown = undefined;
        showInput.mockClear();
        PubSub.default.sub("showDimensionFields", show);
        PubSub.default.sub("showInput", showInput);
    });

    afterEach(() => {
        PubSub.default.remove("showDimensionFields", show);
        PubSub.default.remove("showInput", showInput);
        controller.dispose();
    });

    function handlerAt(point: XYZ) {
        const handler = new PointSnapEventHandler(document, controller, {
            refPoint: () => XYZ.zero,
            dimension: 0b011,
            dimensionFields: boxFields,
        });
        (handler as unknown as { rawPoint: XYZ }).rawPoint = point;
        (handler as unknown as { _snaped: object })._snaped = { point, shapes: [], type: "end" };
        return handler;
    }

    test("a digit opens the fields instead of the single box, and is claimed from the browser", () => {
        const handler = handlerAt(new XYZ({ x: 5, y: 6, z: 0 }));
        const view = createHandlerMockView();
        const event = key("7");
        handler.keyDown(view, event);

        expect(event.prevented).toBe(true);
        expect(showInput).not.toHaveBeenCalled();
        expect(shown).toBeDefined();
        expect(shown!.active).toBe(0);
        expect(shown!.values()).toEqual([7, undefined]);
        // the preview follows the typed width at once
        expect(handler.snaped!.point).toEqual(new XYZ({ x: 7, y: 6, z: 0 }));
    });

    test("Tab moves on, Enter builds with the typed width and the pointer's height", () => {
        const handler = handlerAt(new XYZ({ x: 5, y: 6, z: 0 }));
        const view = createHandlerMockView();
        handler.keyDown(view, key("2"));
        const tab = key("Tab");
        handler.keyDown(view, tab);
        expect(tab.prevented).toBe(true);
        expect(shown!.active).toBe(1);

        handler.keyDown(view, key("Enter"));
        expect(handler.state).toBe("completed");
        expect(handler.snaped!.point).toEqual(new XYZ({ x: 2, y: 6, z: 0 }));
        expect(handler.snaped!.fields).toEqual([2, undefined]);
    });

    test("Escape drops the typing first, then cancels the step", () => {
        const handler = handlerAt(new XYZ({ x: 5, y: 6, z: 0 }));
        const view = createHandlerMockView();
        handler.keyDown(view, key("2"));
        handler.keyDown(view, key("Escape"));
        expect(handler.state).not.toBe("cancelled");
        expect(handler.snaped!.point).toEqual(new XYZ({ x: 5, y: 6, z: 0 }));

        handler.keyDown(view, key("Escape"));
        expect(handler.state).toBe("cancelled");
    });

    test("a click with a typed value builds with it too", () => {
        const handler = handlerAt(new XYZ({ x: 5, y: 6, z: 0 }));
        const view = createHandlerMockView();
        handler.keyDown(view, key("3"));
        handler.pointerDown(view, { pointerType: "mouse", button: 0 } as PointerEvent);
        expect(handler.state).toBe("completed");
        expect(handler.snaped!.fields).toEqual([3, undefined]);
    });

    test("Enter with nothing typed still ends the step as before", () => {
        const handler = handlerAt(new XYZ({ x: 5, y: 6, z: 0 }));
        handler.keyDown(createHandlerMockView(), key("Enter"));
        expect(handler.state).toBe("cancelled");
    });
});
