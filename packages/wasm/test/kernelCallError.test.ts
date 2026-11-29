// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { describe, expect, test } from "@rstest/core";
import { kernelCallError } from "../src/factory";

describe("a kernel call that threw", () => {
    test("an Emscripten abort becomes the «too complex» message, not the raw RuntimeError", () => {
        const message = kernelCallError(
            "MakeThickSolidByJoinTracked Error",
            new Error("RuntimeError: Aborted(undefined). Build with -sASSERTIONS for more info."),
        );
        expect(message).toBe("error.kernel.aborted");
    });

    test("a memory trap is the kernel crash", () => {
        expect(kernelCallError("Fuse Error", new Error("RuntimeError: memory access out of bounds"))).toBe(
            "error.kernel.crashed",
        );
    });

    test("an ordinary failure keeps its label", () => {
        expect(kernelCallError("Fuse Error", new Error("no common edges"))).toBe(
            "Fuse Error: Error: no common edges",
        );
    });
});
