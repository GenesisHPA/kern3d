// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { scrollArrows } from "./scrollArrows";

/** A place to open G-code from: the station's G-code folder or a USB stick. */
export interface FileRoot {
    name: string;
    path: string;
}

/** One folder: its subfolders and the G-code files in it. */
export interface FileListing {
    path: string;
    root: string;
    rootPath: string;
    parent: string | null;
    dirs: string[];
    files: { name: string; size: number; mtime: number }[];
}

/** Where the picker reads from: the station server, or a stand-in for the demo. */
export interface FilesApi {
    roots(): Promise<FileRoot[]>;
    list(path: string): Promise<FileListing>;
    read(path: string): Promise<string>;
    /** Deletes a G-code file; resolves false when it could not. */
    remove(path: string): Promise<boolean>;
}

export function serverFiles(): FilesApi {
    const json = async (url: string) => {
        const r = await fetch(url);
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
    };
    return {
        roots: async () => (await json("/api/files")).roots as FileRoot[],
        list: (path) => json(`/api/files?path=${encodeURIComponent(path)}`) as Promise<FileListing>,
        read: async (path) => {
            const r = await fetch(`/api/files/read?path=${encodeURIComponent(path)}`);
            if (!r.ok)
                throw new Error(r.status === 404 ? "файл не найден или не G-code" : `HTTP ${r.status}`);
            return r.text();
        },
        remove: async (path) => {
            const r = await fetch("/api/files/delete", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ path }),
            });
            return r.ok && ((await r.json()) as { ok: boolean }).ok;
        },
    };
}

/** The demo's files: a folder with a couple of programs and a sub-folder. */
export function demoFiles(): FilesApi {
    const prog = "G21 G90\nG0 Z5\nG0 X0 Y0\nG1 Z-1 F300\nG1 X40 F800\nG1 Y30\nG1 X0\nG1 Y0\nG0 Z5\nM30\n";
    const tree: Record<string, FileListing> = {
        "/G-code": {
            path: "/G-code",
            root: "G-code",
            rootPath: "/G-code",
            parent: null,
            dirs: ["Заказы"],
            files: [
                { name: "Пробная по воздуху.nc", size: 929, mtime: 1764100000 },
                { name: "Крышка корпуса.nc", size: 48213, mtime: 1764400000 },
            ],
        },
        "/G-code/Заказы": {
            path: "/G-code/Заказы",
            root: "G-code",
            rootPath: "/G-code",
            parent: "/G-code",
            dirs: [],
            files: [{ name: "Шильдик 60×20.nc", size: 15400, mtime: 1764450000 }],
        },
    };
    return {
        roots: async () => [{ name: "G-code", path: "/G-code" }],
        list: async (path) => {
            const l = tree[path];
            if (!l) throw new Error("нет такой папки");
            return l;
        },
        read: async () => prog,
        remove: async (path) => {
            const i = path.lastIndexOf("/");
            const l = tree[path.slice(0, i)];
            if (!l) return false;
            l.files = l.files.filter((f) => f.name !== path.slice(i + 1));
            return true;
        },
    };
}

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text) e.textContent = text;
    return e;
}

function size(bytes: number): string {
    if (bytes < 1024) return `${bytes} Б`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} КБ`;
    return `${(bytes / 1024 / 1024).toFixed(1)} МБ`;
}

function date(sec: number): string {
    const d = new Date(sec * 1000);
    const p = (n: number) => String(n).padStart(2, "0");
    return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * The station's own «Открыть G-code» window: dark, over the screen but not covering it, big rows for
 * a finger. A tap selects a file, a second tap on it (or «Открыть») opens it; a tap on a folder
 * goes in. Replaces the kiosk's system dialog, which closed on a double tap without handing the
 * file over. `onPick` gets each chosen file's name and text.
 */
export class FilePicker {
    private readonly box = h("div", "filePicker");
    private readonly list = h("div", "fpList");
    private readonly where = h("div", "fpWhere");
    private readonly roots = h("div", "fpRoots");
    private readonly openBtn = h("button", "primary", "Открыть");
    /** «Удалить»: a first press asks («Удалить?» for 4 s), the second deletes — no dialogs on the kiosk. */
    private readonly deleteBtn = h("button", "danger", "Удалить");
    private armed?: { name: string; timer: ReturnType<typeof setTimeout> };
    /** Told of what went well (a file deleted). */
    onInfo?: (text: string) => void;
    private current?: FileListing;
    private selected?: string;
    private lastTap = { name: "", at: 0 };

    constructor(
        host: HTMLElement,
        private readonly api: FilesApi,
        private readonly onPick: (name: string, text: string) => void,
        private readonly onError: (text: string) => void,
    ) {
        const back = h("button", "fpBack", "↑ Назад");
        back.onclick = () => {
            if (this.current?.parent) void this.go(this.current.parent);
        };
        const refresh = h("button", "fpBack", "⟳");
        refresh.title = "Обновить (вставили флешку)";
        refresh.onclick = () => void this.show(this.current?.path);
        const cancel = h("button", "", "Отмена");
        cancel.onclick = () => this.close();
        this.openBtn.onclick = () => void this.openSelected();
        this.deleteBtn.onclick = () => void this.deleteSelected();
        const listWrap = h("div", "fpListWrap");
        listWrap.append(this.list);
        scrollArrows(listWrap, () => this.list);
        this.box.append(
            h("div", "fpTitle", "Открыть G-code"),
            this.roots,
            h("div", "fpBar"),
            listWrap,
            h("div", "fpBtns"),
        );
        this.box.children[2].append(back, this.where, refresh);
        this.box.children[4].append(this.openBtn, this.deleteBtn, cancel);
        this.box.addEventListener("click", (e) => e.stopPropagation());
        host.append(this.box);
    }

    get isOpen(): boolean {
        return this.box.classList.contains("show");
    }

    /** Opens at the last folder, or the G-code folder the first time. */
    open(): void {
        this.box.classList.add("show");
        void this.show(this.current?.path);
    }

    close(): void {
        this.box.classList.remove("show");
    }

    private async show(path?: string) {
        try {
            const roots = await this.api.roots();
            this.roots.replaceChildren(
                ...roots.map((r) => {
                    const b = h("button", "fpRoot", r.name);
                    b.onclick = () => void this.go(r.path);
                    return b;
                }),
            );
            const target =
                path && roots.some((r) => path === r.path || path.startsWith(`${r.path}/`))
                    ? path
                    : roots[0]?.path;
            if (target) await this.go(target);
        } catch (err) {
            this.list.replaceChildren(
                h("div", "fpEmpty", `Не удалось прочитать папки: ${(err as Error).message}`),
            );
        }
    }

    private async go(path: string) {
        try {
            const l = await this.api.list(path);
            this.current = l;
            this.selected = undefined;
            this.render();
        } catch (err) {
            this.onError(`Не удалось открыть папку: ${(err as Error).message}`);
        }
    }

    private render() {
        const l = this.current;
        if (!l) return;
        const rel = l.path === l.rootPath ? "" : l.path.slice(l.rootPath.length);
        this.where.textContent = `${l.root}${rel}`;
        for (const b of this.roots.querySelectorAll<HTMLButtonElement>(".fpRoot"))
            b.classList.toggle("on", b.textContent === l.root);
        (this.box.querySelector(".fpBack") as HTMLButtonElement).disabled = !l.parent;
        const rows: HTMLElement[] = [];
        for (const d of l.dirs) {
            const row = h("button", "fpRow dir");
            row.append(h("span", "fpIcon", "📁"), h("span", "fpName", d));
            row.onclick = () => void this.go(`${l.path}/${d}`);
            rows.push(row);
        }
        for (const f of l.files) {
            const row = h("button", `fpRow file${this.selected === f.name ? " sel" : ""}`);
            row.append(
                h("span", "fpIcon", "📄"),
                h("span", "fpName", f.name),
                h("span", "fpMeta", `${size(f.size)} · ${date(f.mtime)}`),
            );
            row.onclick = () => this.tapFile(f.name);
            rows.push(row);
        }
        if (rows.length === 0)
            rows.push(h("div", "fpEmpty", "Здесь нет папок и файлов G-code (.nc, .ngc, .gcode, .tap, .txt)"));
        this.list.replaceChildren(...rows);
        this.openBtn.disabled = !this.selected;
        this.deleteBtn.disabled = !this.selected;
        if (this.armed && this.armed.name !== this.selected) this.disarm();
    }

    private disarm() {
        if (this.armed) clearTimeout(this.armed.timer);
        this.armed = undefined;
        this.deleteBtn.textContent = "Удалить";
        this.deleteBtn.classList.remove("armed");
    }

    private async deleteSelected() {
        const l = this.current;
        const name = this.selected;
        if (!l || !name) return;
        if (this.armed?.name !== name) {
            this.disarm();
            this.deleteBtn.textContent = "Точно удалить?";
            this.deleteBtn.classList.add("armed");
            this.armed = { name, timer: setTimeout(() => this.disarm(), 4000) };
            return;
        }
        this.disarm();
        const ok = await this.api.remove(`${l.path}/${name}`).catch(() => false);
        if (!ok) {
            this.onError(`Не удалось удалить «${name}»`);
            return;
        }
        this.onInfo?.(`🗑 Удалён «${name}»`);
        await this.go(l.path);
    }

    private tapFile(name: string) {
        const now = Date.now();
        const second = this.lastTap.name === name && now - this.lastTap.at < 600;
        this.lastTap = { name, at: now };
        this.selected = name;
        this.render();
        if (second) void this.openSelected();
    }

    private async openSelected() {
        const l = this.current;
        const name = this.selected;
        if (!l || !name) return;
        this.openBtn.disabled = true;
        try {
            const text = await this.api.read(`${l.path}/${name}`);
            this.close();
            this.onPick(name, text);
        } catch (err) {
            this.onError(`Не удалось открыть «${name}»: ${(err as Error).message}`);
            this.openBtn.disabled = false;
        }
    }
}
