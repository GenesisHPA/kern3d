// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { describe, expect, test } from "@rstest/core";
import { MoveCopyCommand } from "../../src/commands/moveCopyCommand";

describe("Move/Copy starts from zero", () => {
    test("the last run's offsets and turns are cleared, «Копия» is kept", () => {
        const command = new MoveCopyCommand();
        command.dx = 10;
        command.rx = 90;
        command.rz = 45;
        command.isClone = true;
        command.resetRelativeValues();
        for (const field of MoveCopyCommand.RELATIVE_FIELDS) expect(command[field]).toBe(0);
        expect(command.isClone).toBe(true);
    });
});
