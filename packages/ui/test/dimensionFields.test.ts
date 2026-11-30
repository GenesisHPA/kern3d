// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { DimensionFieldModel, type DimensionFieldsData, XYZ } from "@chili3d/core";
import { afterEach, describe, expect, rs, test } from "@rstest/core";
import { DimensionFieldsLayer } from "../src/viewport/flyout/dimensionFields";

const fields: DimensionFieldsData = {
    fields: [
        { label: "↔", measurement: "length" },
        { label: "↕", measurement: "length" },
    ],
    hint: "prompt.fields.rectangle",
    read: (point) => [
        { value: point.x, anchor: new XYZ({ x: 1, y: 2, z: 0 }) },
        { value: point.y, anchor: new XYZ({ x: 3, y: 4, z: 0 }) },
    ],
    apply: (point) => point ?? XYZ.zero,
};

describe("DimensionFieldsLayer", () => {
    afterEach(() => {
        document.body.replaceChildren();
    });

    function setup(onCommit = rs.fn((_values: (number | undefined)[]) => {})) {
        const model = new DimensionFieldModel(fields, { onCommit });
        model.update(new XYZ({ x: 30, y: 20, z: 0 }), (p) => ({ x: p.x * 10, y: p.y * 10 }));
        const layer = new DimensionFieldsLayer();
        document.body.append(layer);
        layer.show(model);
        const boxes = [...layer.querySelectorAll("input")];
        return { model, layer, boxes, onCommit };
    }

    const press = (box: HTMLInputElement, key: string, shiftKey = false) => {
        const event = new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true });
        box.dispatchEvent(event);
        return event;
    };

    test("shows a box per field with the live readout, where the model places it", () => {
        const { boxes } = setup();
        expect(boxes.map((box) => box.value)).toEqual(["30", "20"]);
        const root = boxes[1].parentElement as HTMLElement;
        expect(root.style.left).toBe("30px");
        expect(root.style.top).toBe("40px");
    });

    test("the first digit focuses the first box at once, caret after it", () => {
        const { model, boxes } = setup();
        model.typeFirst("7");
        expect(document.activeElement).toBe(boxes[0]);
        expect(boxes[0].value).toBe("7");
        expect(boxes[0].selectionStart).toBe(1);
    });

    test("typing locks the field; Tab and a comma move on, both claimed", () => {
        const { model, boxes } = setup();
        model.typeFirst("5");
        boxes[0].value = "50";
        boxes[0].dispatchEvent(new Event("input"));
        expect(model.states[0]).toMatchObject({ text: "50", locked: true });

        const comma = press(boxes[0], ",");
        expect(comma.defaultPrevented).toBe(true);
        expect(document.activeElement).toBe(boxes[1]);

        const tab = press(boxes[1], "Tab");
        expect(tab.defaultPrevented).toBe(true);
        expect(document.activeElement).toBe(boxes[0]);
        press(boxes[0], "Tab", true);
        expect(document.activeElement).toBe(boxes[1]);
    });

    test("Enter in a box builds with the typed values", () => {
        const { model, boxes, onCommit } = setup();
        model.typeFirst("4");
        press(boxes[0], "Enter");
        expect(onCommit).toHaveBeenCalledWith([4, undefined]);
    });

    test("Escape drops the typing and gives the keys back", () => {
        const before = document.createElement("button");
        document.body.append(before);
        before.focus();
        const { model, boxes } = setup();
        model.typeFirst("4");
        expect(document.activeElement).toBe(boxes[0]);

        press(boxes[0], "Escape");
        expect(model.isTyping).toBe(false);
        expect(document.activeElement).toBe(before);
        // the readout is back
        expect(boxes[0].value).toBe("30");
    });

    test("a tap on a field opens it for typing, and the press never reaches the viewport", () => {
        const { model, boxes } = setup();
        const viewport = rs.fn(() => {});
        document.body.addEventListener("pointerdown", viewport);
        try {
            boxes[1].parentElement!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
            boxes[1].focus();
            expect(viewport).not.toHaveBeenCalled();
            expect(model.active).toBe(1);
        } finally {
            document.body.removeEventListener("pointerdown", viewport);
        }
    });

    test("a locked field shows its lock", () => {
        const { model, boxes } = setup();
        model.setText(1, "9");
        const root = boxes[1].parentElement as HTMLElement;
        expect(root.className).toMatch(/locked/);
    });
});
