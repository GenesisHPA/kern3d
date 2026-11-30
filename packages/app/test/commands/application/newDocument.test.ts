// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { I18n } from "@chili3d/core";
import { createMockApplication } from "@chili3d/core/test-utils";
import { describe, expect, test } from "@rstest/core";
import { NewDocument, nextUntitledNumber } from "../../../src/commands/application/newDocument";

describe("NewDocument", () => {
    test("should have command metadata", () => {
        const data = (NewDocument as any).prototype.data;
        expect(data).not.toBeNull();
        expect(data.key).toBe("doc.new");
        expect(data.icon).toBe("icon-plus");
    });

    test("should have isApplicationCommand flag", () => {
        const data = (NewDocument as any).prototype.data;
        expect(data.isApplicationCommand).toBe(true);
    });

    const untitled = (n: number) => I18n.translate("document.untitled{0}", n);

    function appWith(open: string[], saved: string[] | Error) {
        const app = createMockApplication();
        const created: string[] = [];
        (app as any).documents = new Set(open.map((name) => ({ name })));
        (app as any).storage = {
            page: async () => {
                if (saved instanceof Error) throw saved;
                return saved.map((name, index) => ({ id: `d${index}`, name, date: 0, image: "" }));
            },
        };
        app.newDocument = async (name: string) => {
            created.push(name);
            (app as any).documents.add({ name });
            return {} as any;
        };
        return { app, created };
    }

    test("numbers up from the open documents", async () => {
        const { app, created } = appWith([untitled(1), untitled(3)], []);
        await new NewDocument().execute(app);
        await new NewDocument().execute(app);
        expect(created).toEqual([untitled(4), untitled(5)]);
    });

    test("after a reload, the saved documents count too: no second «Документ 1»", async () => {
        const { app, created } = appWith([], [untitled(1), untitled(2), "Кронштейн"]);
        await new NewDocument().execute(app);
        expect(created).toEqual([untitled(3)]);
    });

    test("an empty start is «Документ 1»", async () => {
        const { app, created } = appWith([], []);
        await new NewDocument().execute(app);
        expect(created).toEqual([untitled(1)]);
    });

    test("without storage the open documents still decide", async () => {
        const { app, created } = appWith([untitled(2)], new Error("no indexedDB"));
        expect(await nextUntitledNumber(app)).toBe(3);
        await new NewDocument().execute(app);
        expect(created).toEqual([untitled(3)]);
    });
});
