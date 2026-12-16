// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

/**
 * The station's journal: what the controller and the station said — alarms, errors, FluidNC's
 * own messages (also those at start-up), the link coming and going, jobs, tool changes. Kept by
 * the station server (`/api/log`, a file on disk) so it outlives a restart; shown in ⚙ → Журнал,
 * with a mark on ⚙ while there are errors not looked at.
 */

export type LogLevel = "error" | "warn" | "info";

export interface LogEntry {
    /** Local time, "YYYY-MM-DD HH:MM:SS". */
    t: string;
    level: LogLevel;
    text: string;
}

export interface JournalApi {
    list(): Promise<LogEntry[]>;
    add(level: LogLevel, text: string): Promise<LogEntry>;
    clear(): Promise<void>;
}

export function serverJournal(base = ""): JournalApi {
    return {
        list: async () =>
            ((await (await fetch(`${base}/api/log`)).json()) as { entries: LogEntry[] }).entries,
        add: async (level, text) =>
            (await (
                await fetch(`${base}/api/log`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ level, text }),
                })
            ).json()) as LogEntry,
        clear: async () => {
            await fetch(`${base}/api/log/clear`, { method: "POST" });
        },
    };
}

/** A local time as the server writes it. */
export function stampNow(d = new Date()): string {
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** `?demo` and tests: the journal in memory. */
export function demoJournal(): JournalApi {
    let entries: LogEntry[] = [];
    return {
        list: async () => [...entries],
        add: async (level, text) => {
            const e = { t: stampNow(), level, text };
            entries.push(e);
            return e;
        },
        clear: async () => {
            entries = [];
        },
    };
}

const SEEN_KEY = "kern3d.station.logSeen";
/** At most this many entries in the page (the file keeps more). */
const KEEP = 500;

export class Journal {
    entries: LogEntry[] = [];
    private readonly listeners = new Set<() => void>();
    /** The newest entry time looked at in ⚙ → Журнал. */
    private seen = localStorage.getItem(SEEN_KEY) ?? "";

    constructor(private readonly api: JournalApi) {}

    async load() {
        try {
            const list = await this.api.list();
            // what was added while the list was on its way stays
            const late = this.entries;
            this.entries = [
                ...list,
                ...late.filter((e) => !list.some((l) => l.t === e.t && l.text === e.text)),
            ].slice(-KEEP);
            this.changed();
        } catch {}
    }

    /** A line into the journal: shown at once, kept by the server (its time wins). */
    add(level: LogLevel, text: string) {
        const entry: LogEntry = { t: stampNow(), level, text };
        this.entries.push(entry);
        if (this.entries.length > KEEP) this.entries.splice(0, this.entries.length - KEEP);
        this.changed();
        void this.api
            .add(level, text)
            .then((kept) => {
                entry.t = kept.t;
                this.changed();
            })
            .catch(() => {});
    }

    async clear() {
        await this.api.clear().catch(() => {});
        this.entries = [];
        this.markSeen();
        this.changed();
    }

    /** Errors newer than the last look at the journal. */
    unseenErrors(): number {
        return this.entries.filter((e) => e.level === "error" && e.t > this.seen).length;
    }

    markSeen() {
        const last = this.entries.at(-1)?.t ?? "";
        if (last <= this.seen) return;
        this.seen = last;
        localStorage.setItem(SEEN_KEY, last);
        this.changed();
    }

    onChange(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    private changed() {
        for (const l of this.listeners) l();
    }
}

/** FluidNC's `[MSG:ERR: …]` / `[MSG:WARN: …]` as a journal line; other lines are not for it. */
export function controllerMessage(line: string): { level: LogLevel; text: string } | undefined {
    const m = /^\[MSG:(ERR|WARN)\s*:?\s*(.*?)\]?\s*$/.exec(line);
    if (!m) return undefined;
    return { level: m[1] === "ERR" ? "error" : "warn", text: `FluidNC: ${m[2]}` };
}
