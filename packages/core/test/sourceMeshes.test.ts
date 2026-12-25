// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    decodeSourceMesh,
    encodeSourceMesh,
    encodeSourceMeshSync,
    SourceMeshes,
    sourceMeshKey,
} from "../src/model/sourceMeshes";

/** A closed grid of `n`×`n` quads as triangles (shared corners), in Float32 values like an STL's. */
function grid(n: number, f32 = true): Float64Array {
    const out: number[] = [];
    const v = (i: number, j: number) => {
        const p = [i * 0.1 + 0.013, j * 0.37 - 5.2, Math.sin(i * j) * 3];
        return f32 ? p.map(Math.fround) : p;
    };
    for (let i = 0; i < n; i++) {
        for (let j = 0; j < n; j++) {
            out.push(...v(i, j), ...v(i + 1, j), ...v(i + 1, j + 1));
            out.push(...v(i, j), ...v(i + 1, j + 1), ...v(i, j + 1));
        }
    }
    return Float64Array.from(out);
}

const sameBits = (a: Float64Array, b: Float64Array) =>
    a.length === b.length &&
    new Uint8Array(a.buffer, a.byteOffset, a.byteLength).every(
        (x, i) => x === new Uint8Array(b.buffer, b.byteOffset, b.byteLength)[i],
    );

describe("source meshes: the compact saved form", () => {
    test.each([
        ["Float32 coordinates (an STL's)", grid(20)],
        ["Float64 coordinates (a kernel mesh)", grid(20, false)],
        ["over 65 535 vertices (32-bit indices)", grid(260)],
    ])(
        "%s: read back bit for bit, deflated and not",
        async (_, triangles) => {
            for (const encoded of [
                await encodeSourceMesh(triangles),
                await encodeSourceMesh(triangles, false),
                encodeSourceMeshSync(triangles),
            ]) {
                const back = await decodeSourceMesh(encoded);
                expect(back).toBeDefined();
                expect(sameBits(back!, triangles)).toBe(true);
            }
        },
        60_000,
    ); // 135 000 triangles, three ways: slow under a full run

    test("-0 keeps its sign bit", async () => {
        const triangles = Float64Array.from([0, -0, 1, 2, 3, 4, -0, 0, 5]);
        const back = await decodeSourceMesh(await encodeSourceMesh(triangles));
        expect(sameBits(back!, triangles)).toBe(true);
        expect(Object.is(back![1], -0)).toBe(true);
    });

    test("welded and deflated: far smaller than the raw numbers", async () => {
        const triangles = grid(60);
        const encoded = await encodeSourceMesh(triangles);
        expect(encoded.length).toBeLessThan(triangles.byteLength / 4);
    });

    test("not a saved mesh: undefined, not a throw", async () => {
        expect(await decodeSourceMesh(btoa("hello world, not a mesh"))).toBeUndefined();
        expect(await decodeSourceMesh("")).toBeUndefined();
    });
});

describe("source meshes: kept per document", () => {
    test("the same triangles twice are one entry; the key names their count", () => {
        const doc = {};
        const a = SourceMeshes.add(doc, grid(3));
        const b = SourceMeshes.add(doc, grid(3));
        expect(a).toBe(b);
        expect(a).toMatch(/^stl-[0-9a-f]{16}-18$/);
        expect(SourceMeshes.add(doc, grid(4))).not.toBe(a);
        expect(SourceMeshes.get({}, a)).toBeUndefined();
    });

    test("saved: only the meshes asked for (the referenced ones), none → no field", async () => {
        const doc = {};
        const used = SourceMeshes.add(doc, grid(5));
        SourceMeshes.add(doc, grid(6));
        await SourceMeshes.flush(doc);
        const saved = SourceMeshes.serialize(doc, [used, used]);
        expect(Object.keys(saved!)).toEqual([used]);
        expect(SourceMeshes.serialize(doc, [])).toBeUndefined();
        expect(SourceMeshes.serialize({}, [used])).toBeUndefined();
    });

    test("restored into another document bit for bit; a damaged one is left out", async () => {
        const doc = {};
        const triangles = grid(10);
        const key = SourceMeshes.add(doc, triangles);
        // not flushed: written uncompressed, still read back
        const saved = SourceMeshes.serialize(doc, [key])!;
        const other = {};
        const damaged = encodeSourceMeshSync(grid(9));
        await SourceMeshes.restore(other, { ...saved, [`${key}x`]: damaged, bad: "%%%", num: 5 });
        expect(sameBits(SourceMeshes.get(other, key)!, triangles)).toBe(true);
        expect(SourceMeshes.has(other, `${key}x`)).toBe(false);
        expect(SourceMeshes.has(other, "bad")).toBe(false);
        await SourceMeshes.restore(other, undefined);
        expect(sourceMeshKey(SourceMeshes.get(other, key)!)).toBe(key);
    });

    test("referenced keys: from the nodes that refer to meshes", () => {
        const keys = SourceMeshes.referencedKeys([
            { sourceMeshKeys: () => ["a", "b"] },
            { name: "plain" },
            { sourceMeshKeys: () => ["a"] },
            undefined,
        ]);
        expect([...keys]).toEqual(["a", "b"]);
    });
});
