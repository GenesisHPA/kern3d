// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { I18n, type IShape, isKernelCrash, ShapeTypes } from "@chili3d/core";

/**
 * Kernel calls known to ABORT the kernel on a given input, so they are not made again.
 *
 * An Emscripten abort inside OCCT cannot be caught in C++ (the Release build disables exception
 * catching), so the wrapper turns it into an error string — but the call is not free: each one
 * may leave the shared kernel's heap damaged. A body feature is re-evaluated on every later edit
 * of its chain (a failed result is not cached), so a shell the kernel aborts on re-aborted it on
 * EVERY edit after it — the user drilling a hole behind it got the shell's crash toast back,
 * and the hole never landed (measured on a user's 2 712-face STL lamp, 2026-11-29). Remembering
 * the abort keyed by the call's inputs answers the repeat from here, with no kernel call at all.
 */
/** Enough for any session; the oldest entries go first (a `Set` keeps insertion order). */
const MEMO_LIMIT = 256;
/**
 * The memo outlives the session: a document saved with such a shell in a body re-ran it on the
 * next open, in a fresh kernel, and aborted it again — on every open, before the user could get
 * at the timeline. The keys are plain fingerprints of the inputs, the same in every session.
 */
const STORAGE_KEY = "kern3d.kernelAborts";
const aborted = new Set<string>(loadMemo());

function storage(): Storage | undefined {
    try {
        return globalThis.localStorage ?? undefined;
    } catch {
        return undefined;
    }
}

function loadMemo(): string[] {
    try {
        const stored = JSON.parse(storage()?.getItem(STORAGE_KEY) ?? "[]");
        return Array.isArray(stored)
            ? stored.filter((x): x is string => typeof x === "string").slice(-MEMO_LIMIT)
            : [];
    } catch {
        return [];
    }
}

function saveMemo(): void {
    try {
        storage()?.setItem(STORAGE_KEY, JSON.stringify([...aborted]));
    } catch {
        // a full or refused store only costs the next session one more attempt
    }
}

/** Whether a kernel call's error is a crash/abort (the wrapper's translated text or the raw one). */
export function isKernelAbortError(error: string): boolean {
    return (
        isKernelCrash(error) ||
        error === I18n.translate("error.kernel.aborted") ||
        error === I18n.translate("error.kernel.crashed")
    );
}

/**
 * A fingerprint of a shape for the memo: its face and edge counts and its bounding box. Two
 * different bodies sharing all of them is not a case worth a heavier key — the cost of a false
 * hit is one refused call with a message saying what to change.
 */
export function shapeFingerprint(shape: IShape): string {
    const box = shape.boundingBox();
    const r = (x: number) => x.toFixed(3);
    return [
        shape.findSubShapes(ShapeTypes.face).length,
        shape.findSubShapes(ShapeTypes.edge).length,
        r(box.min.x),
        r(box.min.y),
        r(box.min.z),
        r(box.max.x),
        r(box.max.y),
        r(box.max.z),
    ].join(",");
}

export function kernelAbortedBefore(key: string): boolean {
    return aborted.has(key);
}

export function rememberKernelAbort(key: string): void {
    aborted.delete(key);
    aborted.add(key);
    while (aborted.size > MEMO_LIMIT) aborted.delete(aborted.values().next().value!);
    saveMemo();
}

/** Tests only: forgets every remembered abort. */
export function clearKernelAborts(): void {
    aborted.clear();
    saveMemo();
}

/** Tests only: re-reads the memo from storage, as a new session does. */
export function reloadKernelAbortsForTests(): void {
    aborted.clear();
    for (const key of loadMemo()) aborted.add(key);
}
