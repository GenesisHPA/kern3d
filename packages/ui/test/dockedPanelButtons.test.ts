// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Happy-DOM does no layout, so what keeps OK/Cancel in view is read off the stylesheet itself:
// the row is sticky at the bottom of the panel's scroll box (`.docked .container`), with a
// background of its own so the parameters scrolling under it do not show through.
const css = readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/ribbon/commandContext.module.css"),
    "utf-8",
).replace(/\r\n/g, "\n");

function ruleFor(selector: string): string {
    const start = css.indexOf(selector);
    expect(start).toBeGreaterThanOrEqual(0);
    return css.slice(css.indexOf("{", start) + 1, css.indexOf("}", start));
}

describe("a long docked command panel keeps OK/Cancel in view", () => {
    test("the button row is pinned to the bottom of the scrolling panel", () => {
        const rule = ruleFor(".docked .selectionControl,\n.docked .cancelButton {");
        expect(rule).toMatch(/position:\s*sticky;/);
        expect(rule).toMatch(/bottom:\s*0;/);
    });

    test("it covers what scrolls under it", () => {
        const rule = ruleFor(".docked .selectionControl,\n.docked .cancelButton {");
        expect(rule).toMatch(/background-color:\s*var\(--panel-background-color\);/);
        expect(rule).toMatch(/z-index:\s*1;/);
    });

    test("the panel's scroll box is the container the row lives in", () => {
        expect(ruleFor(".docked .container {")).toMatch(/overflow-y:\s*auto;/);
    });
});
