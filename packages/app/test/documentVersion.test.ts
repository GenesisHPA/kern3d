// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { I18n, type I18nKeys } from "@chili3d/core";
import { createMockApplication } from "@chili3d/core/test-utils";
import { rs } from "@rstest/core";
import { Document } from "../src/document";
import { compareVersions, migrateDocument } from "../src/documentMigration";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const pkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8")) as {
    version: string;
    documentVersion: string;
};

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/**
 * `documentVersion` is the gate in front of `Document.load`: the current version is read as is,
 * an older one only through the steps `documentMigration.ts` lists (0.7.1 → 0.7.2: the imported
 * STL meshes saved — nothing to change), anything else is refused with a message: a newer one
 * says to update Kern3D. It is deliberately NOT `version`: a release bumps `version` alone
 * (`scripts/release.mjs`), and `documentVersion` moves only when the persisted shape changes.
 */
describe("document version", () => {
    test("version and documentVersion are both semver", () => {
        expect(pkg.version).toMatch(SEMVER);
        expect(pkg.documentVersion).toMatch(SEMVER);
    });

    test("the build injects the documentVersion the package declares", () => {
        // rspack's DefinePlugin (and rstest's) feeds `__DOCUMENT_VERSION__` from this
        // field. A typo there would silently let every document load under a version
        // nobody wrote down, which is the one failure this gate exists to prevent.
        expect(Document.version).toBe(pkg.documentVersion);
        expect(__DOCUMENT_VERSION__).toBe(pkg.documentVersion);
    });

    test("a document serializes the version it was built under", () => {
        const document = new Document(createMockApplication(), "version test");
        expect(document.serialize()["version"]).toBe(pkg.documentVersion);
        // no imported meshes: no field for them
        expect("sourceMeshes" in document.serialize()).toBe(false);
    });

    test("every older version a step starts from reaches the current one", () => {
        const migrated = migrateDocument({ version: "0.7.1", name: "old" } as never);
        expect(migrated.ok).toBe(true);
        expect(migrated.ok && migrated.data["version"]).toBe(pkg.documentVersion);
        expect(migrated.ok && migrated.data["name"]).toBe("old");
    });

    test("a document saved before the meshes were (0.7.1, Kern3D ≤ 0.9.23) opens", async () => {
        const alertFn = rs.fn();
        rs.stubGlobal("alert", alertFn);
        try {
            const saved = new Document(createMockApplication(), "old").serialize();
            const loaded = await Document.load(createMockApplication(), { ...saved, version: "0.7.1" });
            expect(alertFn).not.toHaveBeenCalled();
            expect(loaded?.name).toBe("old");
            expect(loaded?.serialize()["version"]).toBe(pkg.documentVersion);
        } finally {
            rs.unstubAllGlobals();
        }
    });

    test.each([
        ["a newer documentVersion: update Kern3D", "0.12.0", "error.document.newerVersion{0}"],
        ["an unknown older one: cannot be opened", "0.6.0", "error.document.version"],
        ["no version at all", undefined, "error.document.version"],
    ])("%s", async (_, version, key) => {
        const alertFn = rs.fn();
        rs.stubGlobal("alert", alertFn);
        try {
            const loaded = await Document.load(createMockApplication(), {
                version,
                name: "other",
                id: "other",
                acts: [],
                variables: [],
            } as never);

            expect(loaded).toBeUndefined();
            expect(alertFn).toHaveBeenCalledTimes(1);
            expect(alertFn).toHaveBeenCalledWith(I18n.translate(key as I18nKeys, version ?? ""));
        } finally {
            rs.unstubAllGlobals();
        }
    });

    test("versions compare by number, not text", () => {
        expect(compareVersions("0.7.10", "0.7.9")).toBeGreaterThan(0);
        expect(compareVersions("0.7.2", "0.7.2")).toBe(0);
        expect(compareVersions("0.6.9", "0.7.0")).toBeLessThan(0);
    });
});
