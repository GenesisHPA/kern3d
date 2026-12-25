// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { I18nKeys, Serialized } from "@chili3d/core";

/**
 * What a saved document needs to become one of the current `documentVersion`, by the version it
 * was saved under: each step takes it to the next version in the list. A version not listed is
 * not read — older ones are the schema the project started from, newer ones say to update.
 *
 * - 0.7.1 → 0.7.2 (0.9.24): the imported STL meshes are saved (`sourceMeshes`, and the imported
 *   feature's `sourceMesh`). Nothing to change: a body without one takes its display mesh for
 *   «Перестроить операциями», as before.
 */
const STEPS: readonly { from: string; to: string; migrate: (data: Serialized) => Serialized }[] = [
    { from: "0.7.1", to: "0.7.2", migrate: (data) => data },
];

export type MigratedDocument =
    | { ok: true; data: Serialized }
    | { ok: false; error: I18nKeys; version: string };

/** `data` brought to the current version; or why it cannot be read (an i18n key with the version). */
export function migrateDocument(data: Serialized, current: string = __DOCUMENT_VERSION__): MigratedDocument {
    let version = String((data as { version?: unknown }).version ?? "");
    let migrated = data;
    while (version !== current) {
        const step = STEPS.find((s) => s.from === version);
        if (step === undefined) {
            return {
                ok: false,
                error:
                    compareVersions(version, current) > 0
                        ? "error.document.newerVersion{0}"
                        : "error.document.version",
                version,
            };
        }
        migrated = { ...step.migrate(migrated), version: step.to };
        version = step.to;
    }
    return { ok: true, data: migrated };
}

/** Semver order of the numeric parts (`1.2.10` after `1.2.9`); not a version sorts first. */
export function compareVersions(a: string, b: string): number {
    const parts = (v: string) =>
        v
            .split(/[.-]/)
            .slice(0, 3)
            .map((p) => Number.parseInt(p, 10) || 0);
    const x = parts(a);
    const y = parts(b);
    for (let i = 0; i < 3; i++) {
        const d = (x[i] ?? 0) - (y[i] ?? 0);
        if (d !== 0) return d;
    }
    return 0;
}
