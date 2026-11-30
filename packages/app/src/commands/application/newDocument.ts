// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { Constants, command, I18n, type IApplication, type ICommand, Logger } from "@chili3d/core";

/**
 * The number after the highest «Документ N» among the open documents and the saved ones the
 * home page lists. A counter kept in memory started over at 1 with every page load, so a
 * reload handed out «Документ 1» again beside the one already saved under that name.
 */
export async function nextUntitledNumber(app: IApplication): Promise<number> {
    const pattern = untitledPattern();
    const names = [...app.documents].map((document) => document.name);
    try {
        const recents = await app.storage.page(Constants.DBName, Constants.RecentTable, 0);
        for (const recent of recents ?? []) {
            if (typeof recent?.name === "string") names.push(recent.name);
        }
    } catch (error) {
        // no storage (a test, a private window): the open documents still count
        Logger.warn("recent documents unavailable", error);
    }
    let highest = 0;
    for (const name of names) {
        const match = pattern.exec(name);
        if (match) highest = Math.max(highest, Number(match[1]));
    }
    return highest + 1;
}

/** «Документ {0}» as a pattern matching any number in the placeholder's place. */
function untitledPattern(): RegExp {
    const marker = "\u0000";
    const template = I18n.translate("document.untitled{0}", marker);
    const escaped = template.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(marker, "(\\d+)");
    return new RegExp(`^${escaped}$`);
}

@command({
    key: "doc.new",
    icon: "icon-plus",
    isApplicationCommand: true,
})
export class NewDocument implements ICommand {
    async execute(app: IApplication): Promise<void> {
        await app.newDocument(I18n.translate("document.untitled{0}", await nextUntitledNumber(app)));
    }
}
