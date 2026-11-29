// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { keepDockedInside, placeDockedPanel, resetDockedPosition } from "../src/ribbon/commandContext";

/** A viewport `hostWidth` wide holding a panel `panelWidth` wide (Happy-DOM does no layout). */
function setup(hostWidth: number, panelWidth: number) {
    const host = document.createElement("div");
    const panel = document.createElement("div");
    host.append(panel);
    const size = { hostWidth, panelWidth };
    Object.defineProperty(panel, "offsetParent", { get: () => host });
    Object.defineProperty(panel, "offsetWidth", { get: () => size.panelWidth });
    Object.defineProperty(host, "clientWidth", { get: () => size.hostWidth });
    Object.defineProperty(host, "clientHeight", { get: () => 800 });
    return { panel, size };
}

describe("a dragged command panel stays inside the viewport", () => {
    afterEach(() => resetDockedPosition());

    test("a panel that grew wider after it was placed is pulled back inside, its buttons reachable", () => {
        const { panel, size } = setup(1000, 80);
        // placed while its fields were not laid out yet: 80 px wide, so x = 900 fitted
        placeDockedPanel(panel, 900, 100);
        expect(panel.style.left).toBe("900px");
        size.panelWidth = 300;
        keepDockedInside(panel);
        expect(panel.style.left).toBe("700px");
        expect(panel.style.top).toBe("100px");
    });

    test("a smaller window pulls it in; a bigger one gives it its dragged place back", () => {
        const { panel, size } = setup(1200, 300);
        placeDockedPanel(panel, 850, 50);
        expect(panel.style.left).toBe("850px");
        size.hostWidth = 1000;
        keepDockedInside(panel);
        expect(panel.style.left).toBe("700px");
        size.hostWidth = 1200;
        keepDockedInside(panel);
        expect(panel.style.left).toBe("850px");
    });

    test("a panel never dragged keeps its CSS place", () => {
        const { panel } = setup(1000, 300);
        keepDockedInside(panel);
        expect(panel.style.left).toBe("");
        expect(panel.style.right).toBe("");
    });
});
