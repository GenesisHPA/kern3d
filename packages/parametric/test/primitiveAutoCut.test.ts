// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { operationForHeight } from "../src/commands/primitiveCommand";

const JOIN = "option.command.operation.join" as const;
const CUT = "option.command.operation.cut" as const;
const NEW = "option.command.operation.new" as const;

describe("a primitive on a body's face: the operation follows the height", () => {
    test("out of the body — joined, into it — cut, and back", () => {
        let state = { operation: JOIN as string, auto: JOIN as string | undefined };
        state = operationForHeight(state.operation as never, state.auto as never, -5);
        expect(state).toEqual({ operation: CUT, auto: CUT });
        state = operationForHeight(state.operation as never, state.auto as never, 3);
        expect(state).toEqual({ operation: JOIN, auto: JOIN });
    });

    test("an operation the user picked in the panel stands", () => {
        // the panel set «new body»: not the automatic one any more
        const r = operationForHeight(NEW as never, JOIN as never, -5);
        expect(r).toEqual({ operation: NEW, auto: undefined });
        // and stays so on the next move
        expect(operationForHeight(CUT as never, undefined, 5)).toEqual({ operation: CUT, auto: undefined });
    });

    test("not on a face (no automatic default): nothing changes", () => {
        expect(operationForHeight(NEW as never, undefined, -5)).toEqual({ operation: NEW, auto: undefined });
    });
});
