// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { rs } from "@rstest/core";
import { SketchCircleCommand } from "../../src/sketch/commands/sketchCircle";
import { SketchConstraintCommand } from "../../src/sketch/commands/sketchConstraints";
import { SketchRectangleCommand } from "../../src/sketch/commands/sketchRectangle";
import { SketchEditor } from "../../src/sketch/editor/sketchEditor";
import "./setup";

class DoneAtOnce extends SketchConstraintCommand {
    protected async executeWithEditor(): Promise<void> {}
}

class EscapedAtTheFirstPick extends SketchConstraintCommand {
    protected async executeWithEditor(): Promise<void> {
        this.beginStep().cancel();
    }
}

describe("sketch tools and Escape", () => {
    test.each([
        ["rectangle", () => new SketchRectangleCommand()],
        ["circle", () => new SketchCircleCommand()],
    ])("the %s tool stays armed after a shape while a sketch is open", (_name, create) => {
        const command = create();
        expect(command.repeatOperation).toBe(false);
        const getActive = rs.spyOn(SketchEditor, "getActive").mockReturnValue({} as SketchEditor);
        try {
            expect(command.repeatOperation).toBe(true);
        } finally {
            getActive.mockRestore();
        }
    });

    test("a one-shot tool that did its job tells the session it finished", async () => {
        const editor = { noteToolFinished: rs.fn() };
        const getActive = rs.spyOn(SketchEditor, "getActive").mockReturnValue(editor as any);
        try {
            await new DoneAtOnce().executeAsync();
            expect(editor.noteToolFinished).toHaveBeenCalledTimes(1);
        } finally {
            getActive.mockRestore();
        }
    });

    test("a tool left with Escape does not: the next Escape may close the sketch", async () => {
        const editor = { noteToolFinished: rs.fn() };
        const getActive = rs.spyOn(SketchEditor, "getActive").mockReturnValue(editor as any);
        try {
            await new EscapedAtTheFirstPick().executeAsync();
            expect(editor.noteToolFinished).not.toHaveBeenCalled();
        } finally {
            getActive.mockRestore();
        }
    });
});
