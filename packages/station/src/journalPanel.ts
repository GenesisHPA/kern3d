// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { Journal, LogEntry, LogLevel } from "./journal";

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text) e.textContent = text;
    return e;
}

type Filter = "all" | "error";

const ICON: Record<LogLevel, string> = { error: "⛔", warn: "⚠", info: "•" };

/** «16.12 19:40:12» (today: only the time). */
function when(t: string): string {
    const [date, time] = t.split(" ");
    const today = new Date();
    const p = (n: number) => String(n).padStart(2, "0");
    const todayStr = `${today.getFullYear()}-${p(today.getMonth() + 1)}-${p(today.getDate())}`;
    if (date === todayStr) return time ?? t;
    const [, m, d] = (date ?? "").split("-");
    return `${d}.${m} ${time ?? ""}`;
}

/**
 * Settings → Журнал: the newest first; all lines or only errors and warnings; cleared with a
 * confirmation. Opening it marks the errors as seen (the mark on ⚙ goes).
 */
export class JournalPanel {
    private readonly list = h("div", "logList");
    private readonly info = h("div", "wifiInfo");
    private filter: Filter = "all";
    private off?: () => void;

    constructor(
        host: HTMLElement,
        private readonly journal: Journal,
    ) {
        const all = h("button", "choice on", "Все");
        const errors = h("button", "choice", "Ошибки и предупреждения");
        const pick = (f: Filter) => {
            this.filter = f;
            all.classList.toggle("on", f === "all");
            errors.classList.toggle("on", f === "error");
            this.render();
        };
        all.onclick = () => pick("all");
        errors.onclick = () => pick("error");
        const filters = h("div", "choices");
        filters.append(all, errors);
        const clear = h("button", "sheetBtn", "Очистить");
        let armed = 0;
        clear.onclick = () => {
            // a second tap within 3 s: no dialog on a touch screen
            if (Date.now() - armed > 3000) {
                armed = Date.now();
                clear.textContent = "Точно очистить?";
                setTimeout(() => (clear.textContent = "Очистить"), 3000);
                return;
            }
            armed = 0;
            clear.textContent = "Очистить";
            void this.journal.clear();
        };
        const bar = h("div", "sectionBar");
        bar.append(this.info, clear);
        host.append(
            bar,
            filters,
            h(
                "p",
                "hint",
                "Тревоги и ошибки контроллера, сообщения FluidNC (и при его запуске), связь, задания, смена фрезы. Хранится на станции, последние 2000 записей.",
            ),
            this.list,
        );
    }

    show() {
        void this.journal.load().then(() => this.journal.markSeen());
        this.off = this.journal.onChange(() => {
            this.render();
            this.journal.markSeen();
        });
        this.render();
        this.journal.markSeen();
    }

    hide() {
        this.off?.();
        this.off = undefined;
    }

    private render() {
        const shown = this.journal.entries.filter((e) => this.filter === "all" || e.level !== "info");
        const errors = this.journal.entries.filter((e) => e.level === "error").length;
        this.info.textContent = `Записей: ${this.journal.entries.length}${errors ? ` · ошибок: ${errors}` : ""}`;
        if (shown.length === 0) {
            this.list.replaceChildren(h("div", "logEmpty", "Пусто"));
            return;
        }
        this.list.replaceChildren(
            ...shown
                .slice(-300)
                .reverse()
                .map((e) => this.row(e)),
        );
    }

    private row(e: LogEntry): HTMLElement {
        const row = h("div", `logRow ${e.level}`);
        row.append(
            h("span", "logIcon", ICON[e.level]),
            h("span", "logTime", when(e.t)),
            h("span", "logText", e.text),
        );
        return row;
    }
}
