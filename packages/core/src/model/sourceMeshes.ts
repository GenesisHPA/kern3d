// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

/**
 * The triangles a body was imported from (an STL's own mesh), kept with the document and saved
 * in it: «Перестроить операциями» reads the part off these — the display mesh the kernel makes
 * of the solid built from them loses faces and slices far worse (a 70 s rebuild became ten
 * minutes after a reload, 0.34 % off instead of 0.00 %).
 *
 * A body refers to its mesh by key (the imported feature's `sourceMesh`), the triangles live
 * once per document here: a copy of the body shares them, and the file carries each mesh once,
 * under `sourceMeshes` next to `models` — only the meshes some node still refers to
 * (`sourceMeshKeys` on a node, see `referencedKeys`).
 *
 * Saved compact: vertices welded by exact value (Float32 when every coordinate is one — an STL's
 * are — else Float64), triangles as indices, byte planes split for the deflate that follows
 * (`CompressionStream`, where there is one), base64. Decoded it is the same numbers, bit for
 * bit; the key is a hash of them, checked on reading — a damaged mesh is dropped (the rebuild
 * then falls back to the display mesh) rather than trusted.
 */

interface Entry {
    triangles: Float64Array;
    /** The saved form, once made (`encodeSourceMesh`); undefined while the deflate runs. */
    encoded?: string;
    pending?: Promise<void>;
}

const stores = new WeakMap<object, Map<string, Entry>>();

function storeOf(document: object): Map<string, Entry> {
    let store = stores.get(document);
    if (store === undefined) {
        store = new Map();
        stores.set(document, store);
    }
    return store;
}

/** A node that refers to kept meshes (the parametric body, by its imported feature). */
interface SourceMeshOwner {
    sourceMeshKeys(): readonly string[];
}

function isOwner(node: unknown): node is SourceMeshOwner {
    return typeof (node as Partial<SourceMeshOwner>)?.sourceMeshKeys === "function";
}

export const SourceMeshes = {
    /**
     * Keeps `triangles` (9 numbers each) with `document`; the key to refer to them by. The same
     * triangles twice are kept once. The compact form is prepared in the background.
     */
    add(document: object, triangles: Float64Array): string {
        const key = sourceMeshKey(triangles);
        const store = storeOf(document);
        if (!store.has(key)) {
            const entry: Entry = { triangles };
            entry.pending = encodeSourceMesh(triangles, true).then(
                (encoded) => {
                    entry.encoded = encoded;
                    entry.pending = undefined;
                },
                () => {
                    entry.pending = undefined; // written uncompressed by `serialize`
                },
            );
            store.set(key, entry);
        }
        return key;
    },

    get(document: object, key: string): Float64Array | undefined {
        return stores.get(document)?.get(key)?.triangles;
    },

    has(document: object, key: string): boolean {
        return stores.get(document)?.has(key) ?? false;
    },

    /** Waits for the compact forms still being made (before a save). */
    async flush(document: object): Promise<void> {
        const store = stores.get(document);
        if (store === undefined) return;
        await Promise.all([...store.values()].map((e) => e.pending));
    },

    /**
     * The kept meshes `keys` refer to, in their saved form; undefined when none (the document
     * then has no `sourceMeshes` field at all). One still deflating is written uncompressed.
     */
    serialize(document: object, keys: Iterable<string>): Record<string, string> | undefined {
        const store = stores.get(document);
        if (store === undefined) return undefined;
        const out: Record<string, string> = {};
        let any = false;
        for (const key of keys) {
            const entry = store.get(key);
            if (entry === undefined || key in out) continue;
            out[key] = entry.encoded ?? encodeSourceMeshSync(entry.triangles);
            any = true;
        }
        return any ? out : undefined;
    },

    /** The meshes a saved document carries, read back (bad ones are left out). */
    async restore(document: object, data: unknown): Promise<void> {
        if (typeof data !== "object" || data === null) return;
        const store = storeOf(document);
        for (const [key, encoded] of Object.entries(data as Record<string, unknown>)) {
            if (typeof encoded !== "string") continue;
            try {
                const triangles = await decodeSourceMesh(encoded);
                if (triangles !== undefined && sourceMeshKey(triangles) === key) {
                    store.set(key, { triangles, encoded });
                }
            } catch {
                // left out: the body falls back to its display mesh
            }
        }
    },

    /** The keys the nodes given refer to (see `SourceMeshOwner`). */
    referencedKeys(nodes: Iterable<unknown>): Set<string> {
        const keys = new Set<string>();
        for (const node of nodes) {
            if (isOwner(node)) for (const key of node.sourceMeshKeys()) keys.add(key);
        }
        return keys;
    },
};

/** A 64-bit hash of the numbers' bits (two FNV-1a lanes) and the triangle count. */
export function sourceMeshKey(triangles: Float64Array): string {
    const words = new Uint32Array(triangles.buffer, triangles.byteOffset, triangles.length * 2);
    let a = 0x811c9dc5;
    let b = 0x01000193 ^ 0x5bd1e995;
    for (let i = 0; i < words.length; i++) {
        const w = words[i];
        a = Math.imul(a ^ w, 0x01000193);
        b = Math.imul(b ^ ((w >>> 16) | (w << 16)), 0x5bd1e995);
        b ^= b >>> 15;
    }
    const hex = (n: number) => (n >>> 0).toString(16).padStart(8, "0");
    return `stl-${hex(a)}${hex(b)}-${triangles.length / 9}`;
}

const MAGIC = 0x314d334b; // "K3M1"
const HEADER = 16;
const FLAG_DEFLATE = 1;
const FLAG_F64 = 2;
const FLAG_U32 = 4;

/** Vertices welded by exact value, triangles as indices: the raw (uncompressed) payload. */
function packMesh(triangles: Float64Array): {
    flags: number;
    triangles: number;
    vertices: number;
    payload: Uint8Array;
} {
    const f32 = triangles.every((v) => Math.fround(v) === v);
    const corners = triangles.length / 3;
    const index = new Uint32Array(corners);
    const seen = new Map<string, number>();
    const unique: number[] = [];
    const bits = new Uint32Array(triangles.buffer, triangles.byteOffset, triangles.length * 2);
    for (let c = 0; c < corners; c++) {
        const o = c * 6;
        // keyed by the exact bits: -0 and 0 stay apart, so the copy is the same bit for bit
        const key = `${bits[o]},${bits[o + 1]},${bits[o + 2]},${bits[o + 3]},${bits[o + 4]},${bits[o + 5]}`;
        let at = seen.get(key);
        if (at === undefined) {
            at = unique.length / 3;
            seen.set(key, at);
            unique.push(triangles[c * 3], triangles[c * 3 + 1], triangles[c * 3 + 2]);
        }
        index[c] = at;
    }
    const vertices = unique.length / 3;
    const u32 = vertices > 0xffff;
    const coords = f32 ? new Float32Array(unique) : new Float64Array(unique);
    const ids = u32 ? index : Uint16Array.from(index);
    const payload = new Uint8Array(coords.byteLength + ids.byteLength);
    payload.set(planes(new Uint8Array(coords.buffer), f32 ? 4 : 8), 0);
    payload.set(
        planes(new Uint8Array(ids.buffer, ids.byteOffset, ids.byteLength), u32 ? 4 : 2),
        coords.byteLength,
    );
    return { flags: (f32 ? 0 : FLAG_F64) | (u32 ? FLAG_U32 : 0), triangles: corners / 3, vertices, payload };
}

function unpackMesh(
    flags: number,
    triangleCount: number,
    vertexCount: number,
    payload: Uint8Array,
): Float64Array {
    const f64 = (flags & FLAG_F64) !== 0;
    const u32 = (flags & FLAG_U32) !== 0;
    const coordBytes = vertexCount * 3 * (f64 ? 8 : 4);
    const idBytes = triangleCount * 3 * (u32 ? 4 : 2);
    if (payload.length !== coordBytes + idBytes) throw new Error("source mesh: wrong size");
    const coordsRaw = unplanes(payload.subarray(0, coordBytes), f64 ? 8 : 4);
    const idsRaw = unplanes(payload.subarray(coordBytes), u32 ? 4 : 2);
    const coords = f64 ? new Float64Array(coordsRaw.buffer) : new Float32Array(coordsRaw.buffer);
    const ids = u32 ? new Uint32Array(idsRaw.buffer) : new Uint16Array(idsRaw.buffer);
    const out = new Float64Array(triangleCount * 9);
    for (let c = 0; c < ids.length; c++) {
        const v = ids[c];
        if (v >= vertexCount) throw new Error("source mesh: bad index");
        out[c * 3] = coords[v * 3];
        out[c * 3 + 1] = coords[v * 3 + 1];
        out[c * 3 + 2] = coords[v * 3 + 2];
    }
    return out;
}

/** Byte `k` of every value together: the slowly changing high bytes then deflate well. */
function planes(bytes: Uint8Array, width: number): Uint8Array {
    const count = bytes.length / width;
    const out = new Uint8Array(bytes.length);
    for (let i = 0; i < count; i++) for (let k = 0; k < width; k++) out[k * count + i] = bytes[i * width + k];
    return out;
}

function unplanes(bytes: Uint8Array, width: number): Uint8Array {
    const count = bytes.length / width;
    const out = new Uint8Array(bytes.length);
    for (let i = 0; i < count; i++) for (let k = 0; k < width; k++) out[i * width + k] = bytes[k * count + i];
    return out;
}

function withHeader(flags: number, triangles: number, vertices: number, body: Uint8Array): Uint8Array {
    const out = new Uint8Array(HEADER + body.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, MAGIC, true);
    view.setUint8(4, flags);
    view.setUint32(8, triangles, true);
    view.setUint32(12, vertices, true);
    out.set(body, HEADER);
    return out;
}

/** The saved form without compression (what a synchronous save writes). */
export function encodeSourceMeshSync(triangles: Float64Array): string {
    const packed = packMesh(triangles);
    return toBase64(withHeader(packed.flags, packed.triangles, packed.vertices, packed.payload));
}

/** The saved form, deflated when the platform can (`compress`) and that makes it smaller. */
export async function encodeSourceMesh(triangles: Float64Array, compress = true): Promise<string> {
    const packed = packMesh(triangles);
    let flags = packed.flags;
    let body = packed.payload;
    if (compress && typeof CompressionStream === "function") {
        const deflated = await transform(body, new CompressionStream("deflate"));
        if (deflated.length < body.length) {
            body = deflated;
            flags |= FLAG_DEFLATE;
        }
    }
    return toBase64(withHeader(flags, packed.triangles, packed.vertices, body));
}

/** The triangles a saved form holds; undefined when it is not one. */
export async function decodeSourceMesh(encoded: string): Promise<Float64Array | undefined> {
    const bytes = fromBase64(encoded);
    if (bytes.length < HEADER) return undefined;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint32(0, true) !== MAGIC) return undefined;
    const flags = view.getUint8(4);
    const triangles = view.getUint32(8, true);
    const vertices = view.getUint32(12, true);
    let payload = bytes.subarray(HEADER);
    if ((flags & FLAG_DEFLATE) !== 0) {
        if (typeof DecompressionStream !== "function") return undefined;
        payload = await transform(payload, new DecompressionStream("deflate"));
    }
    return unpackMesh(flags, triangles, vertices, payload);
}

async function transform(
    bytes: Uint8Array,
    stream: TransformStream<BufferSource, Uint8Array>,
): Promise<Uint8Array> {
    const writer = stream.writable.getWriter();
    void writer.write(bytes as BufferSource).then(() => writer.close());
    const chunks: Uint8Array[] = [];
    let length = 0;
    const reader = stream.readable.getReader();
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        length += value.length;
    }
    const out = new Uint8Array(length);
    let at = 0;
    for (const chunk of chunks) {
        out.set(chunk, at);
        at += chunk.length;
    }
    return out;
}

function toBase64(bytes: Uint8Array): string {
    let text = "";
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
        text += String.fromCharCode(...bytes.subarray(i, i + step));
    }
    return btoa(text);
}

function fromBase64(text: string): Uint8Array {
    const binary = atob(text);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
}
