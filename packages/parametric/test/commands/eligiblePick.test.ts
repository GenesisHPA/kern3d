// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    FolderNode,
    I18n,
    type IApplication,
    type INode,
    type IPicker,
    type ISelection,
    PubSub,
    Signal,
} from "@chili3d/core";
import { TestDocument } from "@chili3d/core/test-utils";
import { ru } from "@chili3d/i18n";
import { rs } from "@rstest/core";
import "../../src/features";
import {
    importedOnlyRefusal,
    pickEligibleNodes,
    rebuildRefusal,
    sourceStillCurrent,
} from "../../src/commands/eligiblePick";
import { RebuildFromMeshCommand } from "../../src/commands/rebuildFromMeshCommand";
import { ParametricBodyNode } from "../../src/parametricBodyNode";

/** A selection that keeps nodes and emits `onNodeChanged` like the app's. */
function fakeSelection(): ISelection {
    let selected: INode[] = [];
    const onNodeChanged = new Signal<(nodes: INode[]) => void>();
    return {
        onNodeChanged,
        onShapeChanged: new Signal(),
        getSelectedNodes: () => [...selected],
        clearSelection: () => {
            selected = [];
        },
        setSelectedNodes(nodes: INode[], toggle: boolean) {
            if (toggle) {
                const off = nodes.filter((n) => selected.includes(n));
                selected = [
                    ...selected.filter((n) => !off.includes(n)),
                    ...nodes.filter((n) => !off.includes(n)),
                ];
            } else {
                selected = [...nodes];
            }
            onNodeChanged.emit([...selected]);
            return selected.length;
        },
    } as unknown as ISelection;
}

/** A document with folders named `names`; the picker runs `during` (the user's clicks) and returns the selection. */
function documentWith(names: string[], during?: (selection: ISelection, nodes: INode[]) => void) {
    const selection = fakeSelection();
    const pickNode = rs.fn(async (_prompt: string, _c: unknown, _o?: unknown) => {
        during?.(selection, nodes);
        return selection.getSelectedNodes() as any[];
    });
    const document = new TestDocument({ selection, picker: { pickNode } as unknown as IPicker });
    const nodes = names.map((name) => new FolderNode({ document, name }));
    for (const node of nodes) document.modelManager.addNode(node);
    return { document, nodes, pickNode, selection };
}

const options = {
    refusal: (node: INode) => (node.name.startsWith("ok") ? undefined : `no:${node.name}`),
    none: () => "nothing usable",
    prompt: "prompt.select.importedBodies" as const,
    multi: true,
};

function toasts() {
    const seen: (string | number)[] = [];
    const listener = (_key: string, text: string | number) => seen.push(text as string);
    PubSub.default.sub("showToast", listener as any);
    return { seen, stop: () => PubSub.default.remove("showToast", listener as any) };
}

describe("pickEligibleNodes", () => {
    test("nothing selected and one usable node: taken at once when the command asks so (takeSole)", async () => {
        const { document, nodes, pickNode } = documentWith(["ok1", "b"]);
        expect(await pickEligibleNodes(document, { ...options, takeSole: true })).toEqual([nodes[0]]);
        expect(pickNode).not.toHaveBeenCalled();
        // two to choose from: the pick
        const two = documentWith(["ok1", "ok2"]);
        await pickEligibleNodes(two.document, { ...options, takeSole: true });
        expect(two.pickNode).toHaveBeenCalledTimes(1);
    });

    test("a selected group stands for the usable nodes inside it (an import arrives in one)", async () => {
        const { document, nodes, pickNode, selection } = documentWith(["file.stl"]);
        const inner = new FolderNode({ document, name: "ok-part" });
        (nodes[0] as FolderNode).add(inner);
        selection.setSelectedNodes([nodes[0]], false);
        const t = toasts();
        try {
            expect(await pickEligibleNodes(document, options)).toEqual([inner]);
            expect(pickNode).not.toHaveBeenCalled();
            expect(t.seen).toEqual([]);
        } finally {
            t.stop();
        }
    });

    test("nothing usable in the document: no picker, a toast saying what is needed", async () => {
        const { document, pickNode } = documentWith(["a", "b"]);
        const t = toasts();
        try {
            expect(await pickEligibleNodes(document, options)).toEqual([]);
            expect(pickNode).not.toHaveBeenCalled();
            expect(t.seen).toEqual(["nothing usable"]);
        } finally {
            t.stop();
        }
    });

    test("a selected node that cannot be used says why; with nothing else usable the command ends", async () => {
        const { document, nodes, pickNode, selection } = documentWith(["a", "b"]);
        selection.setSelectedNodes([nodes[1]], false);
        const t = toasts();
        try {
            expect(await pickEligibleNodes(document, options)).toEqual([]);
            expect(pickNode).not.toHaveBeenCalled();
            expect(t.seen).toEqual(["no:b"]);
        } finally {
            t.stop();
        }
    });

    test("selected usable nodes are taken without a pick", async () => {
        const { document, nodes, pickNode, selection } = documentWith(["ok1", "b", "ok2"]);
        selection.setSelectedNodes([nodes[0], nodes[1], nodes[2]], false);
        expect(await pickEligibleNodes(document, options)).toEqual([nodes[0], nodes[2]]);
        expect(pickNode).not.toHaveBeenCalled();
    });

    test("while picking, an unusable click is explained and dropped; the prompt says how to cancel", async () => {
        const { document, nodes, pickNode } = documentWith(["ok1", "b"], (selection, all) => {
            selection.setSelectedNodes([all[1]], true); // the user clicks the unusable one …
            selection.setSelectedNodes([all[0]], true); // … then the usable one
        });
        const t = toasts();
        try {
            expect(await pickEligibleNodes(document, options)).toEqual([nodes[0]]);
            expect(pickNode).toHaveBeenCalledTimes(1);
            expect(pickNode.mock.calls[0][0]).toBe("prompt.select.importedBodies");
            expect((ru.translation as Record<string, string>)["prompt.select.importedBodies"]).toContain(
                "Esc",
            );
            // the usable click: the pick ends on Enter, which the toast says
            expect(t.seen).toEqual(["no:b", 1]);
            // after the pick the listener is gone: a later selection is not policed
            document.selection.setSelectedNodes([nodes[1]], false);
            expect(t.seen).toEqual(["no:b", 1]);
        } finally {
            t.stop();
        }
    });
});

/** An imported body with later features — the user's lamp: moves, a shell and holes after the import. */
function builtOnBody(document: TestDocument) {
    const body = new ParametricBodyNode({
        document,
        features: [
            { id: "i", type: "imported", brep: "" } as any,
            { id: "s", type: "shell", faces: [], thickness: 2 } as any,
            { id: "h", type: "hole", face: {}, points: [], style: "simple", diameter: 5 } as any,
        ],
    });
    body.name = "lampe";
    return body;
}

describe("«Перестроить операциями» on a document with nothing rebuildable", () => {
    test("a body built on after its import is refused with what to do", () => {
        const document = new TestDocument();
        const refusal = importedOnlyRefusal(builtOnBody(document), "command.modify.rebuildFromMesh");
        expect(refusal).toBe(
            I18n.translate(
                "toast.importedOnly.builtOn{0}{1}{2}",
                "lampe",
                I18n.translate("command.modify.rebuildFromMesh"),
                `${I18n.translate("command.feature.shell")}, ${I18n.translate("command.feature.hole")}`,
            ),
        );
        const folder = new FolderNode({ document, name: "group" });
        expect(importedOnlyRefusal(folder, "command.modify.rebuildFromMesh")).toBe(
            I18n.translate(
                "toast.importedOnly.notImported{0}{1}",
                "group",
                I18n.translate("command.modify.rebuildFromMesh"),
            ),
        );
    });

    test("the command does not enter the picker and ends with a toast", async () => {
        const { document, pickNode } = documentWith([]);
        // a body that does not build: nothing to rebuild
        document.modelManager.addNode(builtOnBody(document));
        const app = { activeView: { document } } as unknown as IApplication;
        const t = toasts();
        try {
            await new RebuildFromMeshCommand().execute(app);
            expect(pickNode).not.toHaveBeenCalled();
            expect(t.seen).toEqual([I18n.translate("toast.rebuildFromMesh.none")]);
        } finally {
            t.stop();
        }
    });
});

/** `body` with a shape that builds, without a kernel. */
function built<T extends INode>(body: T): T {
    Object.defineProperty(body, "shape", { value: { isOk: true, value: {} }, configurable: true });
    return body;
}

describe("«Перестроить операциями» after 0.9.23 (regression)", () => {
    const rebuiltBody = (document: TestDocument) =>
        built(
            new ParametricBodyNode({
                document,
                features: [{ id: "rebuild-0", type: "extrude", sketchId: "s", depth: 5 } as any],
            }),
        );

    test("an imported body built on after its import is rebuilt from its shape, not its STL", () => {
        const lamp = built(builtOnBody(new TestDocument()));
        expect(rebuildRefusal(lamp)).toBeUndefined();
        expect(sourceStillCurrent(lamp)).toBe(false);
        const fresh = new ParametricBodyNode({
            document: new TestDocument(),
            features: [{ id: "i", type: "imported", brep: "" } as any],
        });
        expect(sourceStillCurrent(fresh)).toBe(true);
    });

    test("a body a rebuild made says so and how to start over, not «not imported»", () => {
        const rebuilt = rebuiltBody(new TestDocument());
        rebuilt.name = "Корпус";
        expect(rebuildRefusal(rebuilt)).toBe(
            I18n.translate("toast.rebuildFromMesh.alreadyRebuilt{0}", "Корпус"),
        );
    });

    test("what is not a body says what to do", () => {
        const folder = new FolderNode({ document: new TestDocument(), name: "сетка" });
        expect(rebuildRefusal(folder)).toBe(I18n.translate("toast.rebuildFromMesh.notBody{0}", "сетка"));
    });

    test("a hidden body is no candidate: nothing waits for a click on it", async () => {
        const { document, pickNode } = documentWith([]);
        const hidden = built(
            new ParametricBodyNode({ document, features: [{ id: "i", type: "imported", brep: "" } as any] }),
        );
        const shown = built(
            new ParametricBodyNode({ document, features: [{ id: "i2", type: "imported", brep: "" } as any] }),
        );
        hidden.visible = false;
        document.modelManager.addNode(hidden);
        document.modelManager.addNode(shown);
        const options = {
            refusal: rebuildRefusal,
            none: () => "none",
            prompt: "prompt.select.rebuildBodies" as const,
            multi: true,
            takeSole: true,
        };
        expect(await pickEligibleNodes(document, options)).toEqual([shown]);
        shown.visible = false;
        const t = toasts();
        try {
            expect(await pickEligibleNodes(document, options)).toEqual([]);
            expect(t.seen).toEqual(["none"]);
        } finally {
            t.stop();
        }
        expect(pickNode).not.toHaveBeenCalled();
    });
});
