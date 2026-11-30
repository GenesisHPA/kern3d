// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { INode } from "@chili3d/core";

/**
 * Body names through STEP, done on the text rather than in the kernel's writer.
 *
 * OCCT's plain `STEPControl_Writer` names every PRODUCT after itself — `Open CASCADE STEP
 * translator 8.0 1`, `… 2` per transferred shape — and a re-import shows that as the body's
 * name. Writing the name in the converter would need the XCAF writer and a WASM rebuild, so the
 * export rewrites those PRODUCT names here instead, and an import renames any body that still
 * carries the translator's name (a file another program exported the same way) after the file.
 */

/** The name OCCT's writer gives a product: `Open CASCADE STEP translator <version> <n>`. */
const TRANSLATOR_NAME = /^Open CASCADE STEP translator\b/;
// the writer wraps long records, so the two strings may sit on separate lines
const TRANSLATOR_PRODUCT =
    /PRODUCT\('Open CASCADE STEP translator [^']*',\s*'Open CASCADE STEP translator [^']*'/g;

/**
 * A name as an ISO 10303-21 string body: `'` and `\` doubled, anything outside printable ASCII
 * as `\X2\…\X0\` runs of UTF-16 code units in hex — which is how a Cyrillic name survives.
 */
export function encodeStepString(name: string): string {
    let out = "";
    let wide = "";
    const flush = () => {
        if (wide !== "") out += `\\X2\\${wide}\\X0\\`;
        wide = "";
    };
    for (let i = 0; i < name.length; i++) {
        const code = name.charCodeAt(i);
        if (code >= 0x20 && code <= 0x7e) {
            flush();
            const char = name[i];
            out += char === "'" ? "''" : char === "\\" ? "\\\\" : char;
        } else {
            wide += code.toString(16).toUpperCase().padStart(4, "0");
        }
    }
    flush();
    return out;
}

/**
 * The STEP text with its translator-named PRODUCTs renamed, the k-th one in the file after
 * `names[k]` — the writer emits them in transfer order. The number in the writer's own name is
 * no help: it counts every shape the kernel module has ever written, not this file's.
 */
export function nameStepProducts(step: string, names: readonly string[]): string {
    let index = 0;
    return step.replace(TRANSLATOR_PRODUCT, (whole) => {
        const name = names[index++]?.trim();
        if (!name) return whole;
        const encoded = encodeStepString(name);
        return `PRODUCT('${encoded}','${encoded}'`;
    });
}

/** The file's name without its extension: what an unnamed imported body is called. */
export function fileStem(fileName: string): string {
    const dot = fileName.lastIndexOf(".");
    return dot > 0 ? fileName.slice(0, dot) : fileName;
}

/**
 * Renames, under `root`, every node still carrying the translator's name after `stem` — `stem`
 * for a single one, `stem 1`, `stem 2`… when there are several. Returns how many it renamed.
 */
export function renameTranslatorNodes(root: INode, stem: string): number {
    const found: INode[] = [];
    const visit = (node: INode | undefined) => {
        for (let n = node; n !== undefined; n = n.nextSibling) {
            if (TRANSLATOR_NAME.test(n.name)) found.push(n);
            visit((n as { firstChild?: INode }).firstChild);
        }
    };
    visit((root as { firstChild?: INode }).firstChild);
    found.forEach((node, index) => {
        node.name = found.length === 1 ? stem : `${stem} ${index + 1}`;
    });
    return found.length;
}
