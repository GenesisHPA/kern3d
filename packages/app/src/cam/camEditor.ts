// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { Id, PubSub, ShapeNode, Transaction, workspaceTabs } from "@chili3d/core";
import { bodyOutline, type ModelView } from "../laser/fromModel";
import { button, checkbox, el, heading, numberField, row, select, t, textField } from "../laser/laserUi";
import { importSvg } from "../laser/svgImport";
import { MachineControl } from "./camControl";
import { type MillJob, type MillNode, parseMillJob } from "./camData";
import style from "./camEditor.module.css";
import { millProgram, POST_KINDS } from "./camGcode";
import { toolIconSvg, toolSvg } from "./camToolShape";
import {
    type CamTool,
    defaultKnife,
    defaultTools,
    isKnife,
    knifeOf,
    loadTools,
    newToolId,
    storeTools,
    TOOL_KINDS,
} from "./camTools";
import { CamView } from "./camView";
import { knifeCanDo } from "./dragKnife";
import { jobFromSolid, readSolid } from "./fromSolid";
import { cuttingData, MATERIALS } from "./materials";
import type { Pt } from "./offset";
import { ringArea } from "./offset";
import {
    activeRotary,
    axisPlacement,
    defaultRotary,
    parseAngles,
    type RotarySettings,
    sideStock,
    sideSurface,
    toPartFrame,
} from "./rotary";
import { type HeightField, heightField } from "./surface3d";
import {
    type CamOperation,
    OPERATION_KINDS,
    type OperationKind,
    PROFILE_SIDES,
    ROTARY_OPERATION_KINDS,
} from "./toolpath";
import { commandFrames, VFD_PRESETS, VfdSpindle, type VfdTransport } from "./vfd";

type Panel = "ops" | "tools" | "machine" | "spindle";

/** A number field of a tool: its label key, how to read the value, how to set it. */
type ToolField = (
    key: string,
    get: (x: CamTool) => number,
    set: (x: CamTool, v: number) => void,
) => HTMLElement;

/** Kinds that work on hole centres rather than outlines. */
const POINT_KINDS: OperationKind[] = ["drill", "helix", "thread"];

/** Circles among the rings: their centres (for drilling), from round closed outlines. */
function circleCentres(rings: Pt[][]): Pt[] {
    const out: Pt[] = [];
    for (const r of rings) {
        if (r.length < 8) continue;
        const c = {
            x: r.reduce((s, p) => s + p.x, 0) / r.length,
            y: r.reduce((s, p) => s + p.y, 0) / r.length,
        };
        const d = r.map((p) => Math.hypot(p.x - c.x, p.y - c.y));
        const mean = d.reduce((s, x) => s + x, 0) / d.length;
        if (mean > 0 && Math.max(...d.map((x) => Math.abs(x - mean))) < mean * 0.05) out.push(c);
    }
    return out;
}

/**
 * The milling editor: the stock, operations in order with their tools, the machine and the
 * spindle's inverter on the left; the stock in 3D with the paths and the cut animated on the
 * right; G-code out. It covers the model as the laser editor does.
 */
/** A tool's picture (our own generated SVG, no user text in it) as an element. */
function toolPicture(svg: string, className: string): HTMLSpanElement {
    const span = el("span", { className });
    span.innerHTML = svg;
    return span;
}

/** A glyph per operation kind for its card. */
const KIND_ICON: Record<OperationKind, string> = {
    profile: "◻",
    pocket: "▣",
    engrave: "✎",
    drill: "⊙",
    facing: "▤",
    helix: "◎",
    thread: "⧖",
    chamfer: "◺",
    vcarve: "V",
    rough3d: "⛰",
    finish3d: "≋",
    wrap4: "↻",
    helix4: "⟳",
};

/** A bar button with a glyph before its label. */
function iconButton(icon: string, key: string, action: () => void, title?: string): HTMLButtonElement {
    const b = button(key, action, title);
    b.classList.add(style.icon);
    b.setAttribute("data-icon", icon);
    return b;
}

export class MillEditor {
    private static readonly editors = new Map<string, MillEditor>();
    private readonly dialog = document.createElement("dialog");
    private readonly left = el("div", { className: style.panel });
    private readonly view = new CamView();
    private readonly status = el("span", { className: style.status });
    private data: MillJob;
    private panel: Panel = "ops";
    private selected: string | undefined;
    private regen = 0;
    private vfd?: VfdSpindle;
    private vfdPort?: { close(): Promise<void> };
    private readonly control = new MachineControl({
        machine: () => this.data.machine,
        programLines: () =>
            this.program()
                .gcode.split("\n")
                .map((l) => l.trim())
                .filter((l) => l !== ""),
        tools: () => this.data.tools,
        summary: () => {
            const p = this.program();
            return { bounds: p.bounds, seconds: p.seconds };
        },
        vfd: () => (this.data.vfd.enabled ? this.vfd : undefined),
        knife: () => this.program().knife,
    });
    private stage!: HTMLElement;
    private mode: "prepare" | "control" = "prepare";
    private readonly body = el("div");
    readonly tab;

    static open(node: MillNode) {
        let e = MillEditor.editors.get(node.id);
        if (e === undefined) {
            e = new MillEditor(node);
            MillEditor.editors.set(node.id, e);
        }
        workspaceTabs.open(e.tab);
    }

    static lastOpened: string | undefined;

    private constructor(private readonly node: MillNode) {
        this.data = node.data;
        this.tab = {
            id: node.id,
            title: () => this.node.name,
            icon: "icon-layer-group",
            show: () => this.reveal(),
            hide: () => {
                if (this.dialog.open) this.dialog.close();
            },
            close: () => this.close(),
        };
        this.dialog.className = style.dialog;
        const stage = el("div", { className: style.stage });
        stage.append(this.view.element);
        this.stage = stage;
        this.body.className = style.body;
        this.body.append(this.left, stage);
        const frame = el("div", { className: style.frame }, this.topBar(), this.body);
        this.dialog.append(frame);
        this.node.onPropertyChanged(this.onNodeChanged);
        this.view.onProgress = (done, total) => {
            this.progressText = `${done} / ${total}`;
            this.progressBar.style.width = `${total > 0 ? (100 * done) / total : 0}%`;
            this.showStatus();
        };
    }

    private readonly progressBar = el("div");
    private progressText = "";
    private programText = "";
    private showStatus() {
        this.status.textContent = [this.programText, this.progressText].filter((x) => x).join(" · ");
    }

    private reveal() {
        MillEditor.lastOpened = this.node.id;
        if (!this.dialog.isConnected) document.body.append(this.dialog);
        if (!this.dialog.open) this.dialog.show();
        this.render();
        this.schedule();
    }

    /** Undo / redo replaced the job under us; a rename shows on the tab. */
    private readonly onNodeChanged = (property: string | number | symbol) => {
        if (property === "name") workspaceTabs.changed();
        if (property === "content" && this.node.content !== JSON.stringify(this.data)) this.reload();
    };

    private close() {
        this.node.removePropertyChanged(this.onNodeChanged);
        this.view.dispose();
        this.control.dispose();
        void this.vfdPort?.close();
        this.dialog.close();
        this.dialog.remove();
        MillEditor.editors.delete(this.node.id);
        workspaceTabs.remove(this.node.id);
    }

    /** The job changed: stored (one undo step), the panel and the preview again. */
    private commit(rerender = true) {
        const content = JSON.stringify(this.data);
        if (content !== this.node.content)
            Transaction.execute(this.node.document, "mill.edit", () => {
                this.node.content = content;
            });
        if (rerender) this.render();
        this.schedule();
    }

    private schedule() {
        clearTimeout(this.regen);
        this.regen = window.setTimeout(() => void this.preview(), 250);
    }

    private program() {
        const rot = activeRotary(this.data.machine.rotary);
        return millProgram(
            this.data.operations,
            this.data.tools,
            this.data.machine,
            rot ? undefined : this.surface(),
            this.data.stock,
            rot ? (deg) => this.sideSurface(rot, deg) : undefined,
        );
    }

    /** 4th axis, indexed: the part seen from above turned to a side, kept per angle. */
    private sideCache: { key: string; mesh: unknown; fields: Map<number, HeightField> } | undefined;
    private sideSurface(rot: RotarySettings, deg: number): HeightField | undefined {
        const mesh = this.modelForView();
        if (!mesh) return undefined;
        const key = JSON.stringify([this.data.stock, rot]);
        if (this.sideCache?.key !== key || this.sideCache.mesh !== mesh)
            this.sideCache = { key, mesh, fields: new Map() };
        let field = this.sideCache.fields.get(deg);
        if (!field) {
            field = sideSurface(mesh, this.data.stock, rot, deg);
            this.sideCache.fields.set(deg, field);
        }
        return field;
    }

    /** The part's heights for 3D operations: from the job's body, kept while it and the stock stay. */
    private surfaceCache: { mesh: unknown; stock: string; field: HeightField } | undefined;
    private surface(): HeightField | undefined {
        if (
            !this.data.operations.some(
                (o) => !o.hidden && (o.kind === "rough3d" || o.kind === "finish3d" || o.onSurface === true),
            )
        )
            return undefined;
        const mesh = this.modelForView();
        if (!mesh) return undefined;
        const stock = JSON.stringify(this.data.stock);
        if (this.surfaceCache?.mesh === mesh && this.surfaceCache.stock === stock)
            return this.surfaceCache.field;
        const field = heightField(mesh, this.data.stock);
        this.surfaceCache = { mesh, stock, field };
        return field;
    }

    private async preview() {
        const p = this.program();
        const min = Math.floor(p.seconds / 60);
        const sec = Math.round(p.seconds % 60);
        this.programText = t("mill.estimate", `${min}:${String(sec).padStart(2, "0")}`);
        const knifeSkips = p.skipped.filter((x) => x.reason === "knifeOp" || x.reason === "knifeJob").length;
        if (p.skipped.length > knifeSkips)
            this.programText += ` · ${t("mill.skipped", p.skipped.length - knifeSkips)}`;
        if (knifeSkips > 0) this.programText += ` · ${t("mill.knife.skipped", knifeSkips)}`;
        if (p.knife) this.programText += ` · ✂ ${t("mill.knife.job")}`;
        this.showStatus();
        this.view.setModel(this.modelForView());
        const rot = activeRotary(this.data.machine.rotary);
        if (!rot) {
            await this.view.show(this.data, p);
            return;
        }
        // 4th axis: the paths shown where they go on the part (as it sits at A 0), round the axis
        const shown = {
            ...p,
            moves: p.moves.map((m) => ({ ...m, moves: toPartFrame(m.moves, rot.axis) })),
        };
        const R = rot.diameter / 2;
        const side = sideStock(this.data.stock, rot);
        await this.view.show({ ...this.data, stock: { ...side, top: R, bottom: -R } }, shown, rot);
    }

    private readonly modeButtons = el("span");

    private setMode(mode: "prepare" | "control") {
        this.mode = mode;
        if (mode === "control") {
            this.control.element.classList.add(style.control);
            this.control.show();
            this.body.replaceChildren(this.control.element, this.stage);
        } else this.body.replaceChildren(this.left, this.stage);
        this.showModes();
    }

    private showModes() {
        const make = (m: "prepare" | "control") => {
            const b = button(m === "prepare" ? "cnc.mode.prepare" : "cnc.mode.control", () =>
                this.setMode(m),
            );
            b.classList.add(style.icon);
            b.setAttribute("data-icon", m === "prepare" ? "✎" : "🕹");
            if (m === this.mode) b.classList.add(style.on);
            return b;
        };
        this.modeButtons.className = style.segmented;
        this.modeButtons.replaceChildren(make("prepare"), make("control"));
    }

    // ---- top bar ----------------------------------------------------------------------------

    private topBar(): HTMLElement {
        const speeds = [10, 50, 200, 1000, 5000];
        const speed = select(
            speeds.map((v) => ({ value: String(v), label: `×${v / 50}` })),
            "50",
            (v) => (this.view.speed = Number(v)),
        );
        const bar = el(
            "div",
            { className: style.topBar },
            el(
                "span",
                { className: style.group },
                iconButton("←", "mill.toModel", () => workspaceTabs.activate(undefined)),
            ),
            el("span", { className: style.group }, this.modeButtons),
            // not tried on real machines yet: say so where every milling session starts
            el("span", {
                className: style.betaBadge,
                textContent: t("mill.beta"),
                title: t("mill.beta.hint"),
                onclick: () => PubSub.default.pub("showToast", "mill.beta.hint" as never),
            }),
            el(
                "span",
                { className: style.group },
                iconButton("⇪", "mill.importSvg", () => void this.importSvgFile()),
                iconButton("⤓", "mill.saveGcode", () => this.saveGcode()),
                iconButton("📡", "mill.sendStation", () => void this.sendToStation()),
            ),
            el(
                "span",
                { className: style.group },
                iconButton("▶", "mill.play", () => this.view.play()),
                iconButton("⏸", "mill.pause", () => this.view.pause()),
                iconButton("⏮", "mill.restart", () => this.view.restart()),
                iconButton("⏭", "mill.finish", () => this.view.finish()),
                el("span", { className: style.muted, textContent: t("mill.speed") }),
                speed,
            ),
            this.status,
            el("div", { className: style.progress }, this.progressBar),
        );
        this.showModes();
        return bar;
    }

    private async importSvgFile() {
        const input = el("input", { type: "file", accept: ".svg,image/svg+xml" });
        input.onchange = async () => {
            const file = input.files?.[0];
            if (!file) return;
            const svg = importSvg(await file.text());
            if (!svg || svg.paths.length === 0) {
                PubSub.default.pub("showToast", "mill.svgEmpty" as never);
                return;
            }
            this.addShape(
                file.name.replace(/\.svg$/i, ""),
                svg.paths.map((p) => p.points),
            );
        };
        input.click();
    }

    /** The body's triangles in world mm, faces as index ranges. */
    private bodyMesh(bodyId: string, flip = false) {
        const node = this.node.document.modelManager.findNode((n) => n.id === bodyId);
        if (!(node instanceof ShapeNode) || !node.shape.isOk) return undefined;
        const faces = node.shape.value.mesh.faces;
        if (!faces || faces.index.length === 0) return undefined;
        const world = node.worldTransform();
        const position = new Float32Array(world.ofPoints(faces.position));
        // side B: the part turned over about X (Y and Z reversed — still a proper turn)
        if (flip)
            for (let i = 0; i < position.length; i += 3) {
                position[i + 1] = -position[i + 1];
                position[i + 2] = -position[i + 2];
            }
        return {
            name: node.name,
            position,
            index: faces.index,
            faces: faces.range.map((r) => ({ start: r.start, count: r.count })),
        };
    }

    /**
     * «Распознать деталь»: the body read as a 2.5D part — the stock set round it, a pocket per
     * level (each from the one above), the holes through, the outline cut out with tabs.
     */
    private readPart(bodyId: string, setup: "single" | "A" | "B" = "single", adaptive = true) {
        const mesh = this.bodyMesh(bodyId, setup === "B");
        const reading = mesh && readSolid(mesh);
        if (!mesh || !reading) {
            PubSub.default.pub("showToast", "mill.modelEmpty" as never);
            return;
        }
        const made = jobFromSolid(reading, this.data.tools, 8, { setup, adaptive });
        this.data.stock = made.stock;
        this.data.model = { bodyId, shift: made.shift, flip: setup === "B" ? true : undefined };
        for (const op of made.operations) this.data.operations.push({ ...op, id: Id.generate() });
        this.modelCache = undefined;
        this.commit();
        PubSub.default.pub(
            "showToast",
            (made.notes.includes("noChamferTool") || made.notes.includes("chamferAngle")
                ? "mill.fromSolid.chamferTool"
                : made.notes.includes("sloped")
                  ? "mill.fromSolid.sloped"
                  : made.notes.includes("tooSmall")
                    ? "mill.fromSolid.tooSmall"
                    : "mill.fromSolid.done") as never,
            made.operations.length,
        );
    }

    /** The job's body moved onto the stock, kept while the body's shape stays the same. */
    private modelCache: { key: unknown; mesh: { position: Float32Array; index: Uint32Array } } | undefined;
    private modelForView() {
        const m = this.data.model;
        if (!m) return undefined;
        const node = this.node.document.modelManager.findNode((n) => n.id === m.bodyId);
        if (!(node instanceof ShapeNode) || !node.shape.isOk) return undefined;
        const key = `${m.shift.join(",")}|${m.flip ? 1 : 0}|${node.worldTransform().toArray().join(",")}`;
        if (this.modelCache?.key === key && this.modelShape === node.shape.value) return this.modelCache.mesh;
        const mesh = this.bodyMesh(m.bodyId, m.flip === true);
        if (!mesh) return undefined;
        const position = mesh.position.slice();
        for (let i = 0; i < position.length; i += 3) {
            position[i] += m.shift[0];
            position[i + 1] += m.shift[1];
            position[i + 2] += m.shift[2];
        }
        this.modelShape = node.shape.value;
        this.modelCache = { key, mesh: { position, index: Uint32Array.from(mesh.index) } };
        return this.modelCache.mesh;
    }
    private modelShape: unknown;

    private addFromModel(bodyId: string, view: ModelView) {
        const outline = bodyOutline(this.node.document, bodyId, view);
        const node = this.node.document.modelManager.findNode((n) => n.id === bodyId);
        if (!outline || outline.paths.length === 0) {
            PubSub.default.pub("showToast", "mill.modelEmpty" as never);
            return;
        }
        this.addShape(
            node?.name ?? "",
            outline.paths.map((p) => p.points),
        );
    }

    /** A shape onto the stock (at its corner), and the stock grown to hold it if it must. */
    private addShape(name: string, rings: Pt[][]) {
        const id = Id.generate();
        const s = this.data.stock;
        const margin = 5;
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const r of rings)
            for (const p of r) {
                minX = Math.min(minX, p.x);
                minY = Math.min(minY, p.y);
                maxX = Math.max(maxX, p.x);
                maxY = Math.max(maxY, p.y);
            }
        const dx = s.minX + margin - minX;
        const dy = s.minY + margin - minY;
        const moved = rings.map((r) => r.map((p) => ({ x: p.x + dx, y: p.y + dy })));
        s.width = Math.max(s.width, maxX - minX + 2 * margin);
        s.height = Math.max(s.height, maxY - minY + 2 * margin);
        this.data.shapes.push({ id, name, rings: moved, points: circleCentres(moved) });
        this.commit();
    }

    /**
     * «Отправить на станок»: the program into the Kern3D CNC station's queue over the local
     * network (the desktop program only — a web page may not reach plain http on the network).
     * The station's address is set in «Станок» and kept on this computer.
     */
    private async sendToStation() {
        const api = (
            globalThis as {
                kern3dDesktop?: {
                    station?: {
                        send(a: string, n: string, t: string): Promise<{ ok: boolean; error?: string }>;
                    };
                };
            }
        ).kern3dDesktop?.station;
        if (!api) {
            PubSub.default.pub("showToast", "mill.sendStation.desktopOnly" as never);
            return;
        }
        const KEY = "kern3d.station.address";
        const address = (localStorage.getItem(KEY) ?? "").trim();
        if (!address) {
            // the address is set once in «Станок»
            this.panel = "machine";
            this.render();
            PubSub.default.pub("showToast", "mill.sendStation.address" as never);
            return;
        }
        const p = this.program();
        if (p.moves.length === 0) {
            PubSub.default.pub("showToast", "mill.sendStation.empty" as never);
            return;
        }
        const r = await api.send(address, this.node.name, p.gcode);
        if (r.ok) PubSub.default.pub("showToast", "mill.sendStation.sent" as never, address);
        else {
            PubSub.default.pub("showToast", "mill.sendStation.failed" as never, address, r.error ?? "");
        }
    }

    private saveGcode() {
        const p = this.program();
        const blob = new Blob([p.gcode], { type: "text/plain" });
        const a = el("a", { href: URL.createObjectURL(blob), download: `${this.node.name}.nc` });
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    }

    // ---- left panel -------------------------------------------------------------------------

    private render() {
        const tabs = el(
            "div",
            { className: `${style.segmented} ${style.tabs}` },
            ...(["ops", "tools", "machine", "spindle"] as Panel[]).map((p) => {
                const b = button(`mill.panel.${p}`, () => {
                    this.panel = p;
                    this.render();
                });
                if (p === this.panel) b.classList.add(style.on);
                return b;
            }),
        );
        const content =
            this.panel === "ops"
                ? this.opsPanel()
                : this.panel === "tools"
                  ? this.toolsPanel()
                  : this.panel === "machine"
                    ? this.machinePanel()
                    : this.spindlePanel();
        const body = el("div", {}, ...content);
        if (this.panel !== this.shownPanel) body.className = style.content; // fade in on a switch only
        this.shownPanel = this.panel;
        this.left.replaceChildren(tabs, body);
    }

    private shownPanel: Panel | undefined;
    private shownOp: string | undefined;

    private opsPanel(): HTMLElement[] {
        const out: HTMLElement[] = [heading("mill.shapes")];
        const bodies = this.node.document.modelManager.findNodes(
            (n) => n instanceof ShapeNode && !n.isReferenceGeometry && n.shape.isOk,
        );
        if (bodies.length > 0) {
            let body = bodies[0].id;
            let view: ModelView = "top";
            let setup: "single" | "A" | "B" = "single";
            // adaptive clearing is on by default (the checkbox turns it off)
            let adaptive = true;
            out.push(
                el(
                    "div",
                    { className: style.pair },
                    select(
                        bodies.map((b) => ({ value: b.id, label: b.name })),
                        body,
                        (v) => (body = v),
                    ),
                    select(
                        (["top", "front", "right"] as ModelView[]).map((v) => ({
                            value: v,
                            label: t(`laser.fromModel.${v}`),
                        })),
                        view,
                        (v) => (view = v),
                    ),
                ),
                el(
                    "div",
                    { className: style.buttons },
                    select(
                        (["single", "A", "B"] as const).map((v) => ({
                            value: v,
                            label: t(`mill.setup.${v}`),
                        })),
                        setup,
                        (v) => (setup = v),
                    ),
                    button("mill.fromSolid", () => this.readPart(body, setup, adaptive)),
                    button("mill.fromModel", () => this.addFromModel(body, view)),
                ),
                row(
                    "mill.fromSolid.adaptive",
                    checkbox(adaptive, (v) => (adaptive = v)),
                ),
            );
        }
        if (this.data.shapes.length === 0)
            out.push(el("div", { className: style.muted, textContent: t("mill.shapes.none") }));
        for (const s of this.data.shapes)
            out.push(
                el(
                    "div",
                    { className: style.item },
                    el("span", {
                        textContent: `${s.name} (${s.rings.length}${s.points.length ? `, ⌀×${s.points.length}` : ""})`,
                    }),
                    button("mill.delete", () => {
                        this.data.shapes = this.data.shapes.filter((x) => x.id !== s.id);
                        this.commit();
                    }),
                ),
            );

        out.push(heading("mill.operations"));
        out.push(
            el(
                "div",
                { className: style.buttons },
                ...OPERATION_KINDS.map((k) =>
                    button(`mill.op.${k}`, () => this.addOperation(k), `mill.op.${k}.hint`),
                ),
                button("mill.op.knife", () => this.addKnifeCut(), "mill.op.knife.hint"),
            ),
            ...this.rotaryOps(),
        );
        this.data.operations.forEach((op, i) => {
            const tool = this.data.tools.find((x) => x.id === op.toolId);
            const selected = op.id === this.selected;
            const line = el(
                "div",
                {
                    className: [style.op, selected ? style.opOn : "", op.hidden ? style.opOff : ""]
                        .filter((c) => c)
                        .join(" "),
                    onclick: (e: MouseEvent) => {
                        if ((e.target as HTMLElement).closest("button")) return;
                        this.selected = this.selected === op.id ? undefined : op.id;
                        this.render();
                    },
                },
                el("span", { className: style.grip, textContent: "⋮⋮" }),
                el("span", { className: style.kind, textContent: KIND_ICON[op.kind] ?? "•" }),
                el("span", {
                    className: style.name,
                    textContent: `${i + 1}. ${op.name || t(`mill.op.${op.kind}`)}${
                        op.indexAngles?.length ? ` · A ${op.indexAngles.join("/")}` : ""
                    } ${op.hidden ? "(откл.)" : ""}`,
                }),
                el(
                    "span",
                    { className: style.tool },
                    ...(tool ? [toolPicture(toolIconSvg(tool, 16), style.toolIcon)] : []),
                    tool ? `T${tool.number}` : "?",
                ),
                button("mill.up", () => this.moveOp(i, -1)),
                button("mill.down", () => this.moveOp(i, 1)),
            );
            line.setAttribute("data-kind", op.kind);
            out.push(line);
            if (selected) {
                const card = el("div", { className: style.opBody }, ...this.opEditor(op));
                card.style.setProperty("--m-accent", "var(--k)");
                if (this.shownOp !== op.id) card.classList.add(style.opening);
                out.push(card);
            }
        });
        this.shownOp = this.selected;
        return out;
    }

    /**
     * «4-я ось»: the two modes apart — indexed (3+1: a 3-axis strategy once per side) and
     * continuous (wrapping an outline, a helical groove / thread) — and the part put on the axis.
     */
    private rotaryOps(): HTMLElement[] {
        const rot = activeRotary(this.data.machine.rotary);
        const out: HTMLElement[] = [heading("mill.rotary.ops")];
        if (!rot) {
            out.push(
                el("div", { className: style.muted, textContent: t("mill.rotary.off") }),
                el(
                    "div",
                    { className: style.buttons },
                    button("mill.rotary.turnOn", () => {
                        this.data.machine.rotary = {
                            ...(this.data.machine.rotary ?? defaultRotary()),
                            enabled: true,
                        };
                        this.commit();
                    }),
                ),
            );
            return out;
        }
        let strategy: OperationKind = this.data.model ? "rough3d" : "facing";
        let angles = "0, 90, 180, 270";
        const bodies = this.node.document.modelManager.findNodes(
            (n) => n instanceof ShapeNode && !n.isReferenceGeometry && n.shape.isOk,
        );
        let body = this.data.model?.bodyId ?? bodies[0]?.id ?? "";
        out.push(
            el("div", { className: style.muted, textContent: t("mill.rotary.index.hint") }),
            el(
                "div",
                { className: style.pair },
                select(
                    OPERATION_KINDS.map((k) => ({ value: k, label: t(`mill.op.${k}`) })),
                    strategy,
                    (v) => (strategy = v),
                ),
                textField(angles, (v) => (angles = v)),
            ),
            el(
                "div",
                { className: style.buttons },
                button(
                    "mill.rotary.index",
                    () => this.addIndexed(strategy, parseAngles(angles)),
                    "mill.rotary.index.title",
                ),
            ),
            el("div", { className: style.muted, textContent: t("mill.rotary.wrap.hint") }),
            el(
                "div",
                { className: style.buttons },
                ...ROTARY_OPERATION_KINDS.map((k) =>
                    button(`mill.op.${k}`, () => this.addOperation(k), `mill.op.${k}.hint`),
                ),
            ),
        );
        if (bodies.length > 0)
            out.push(
                el(
                    "div",
                    { className: style.pair },
                    select(
                        bodies.map((b) => ({ value: b.id, label: b.name })),
                        body,
                        (v) => (body = v),
                    ),
                    button("mill.rotary.place", () => this.placeOnAxis(body, rot), "mill.rotary.place.hint"),
                ),
            );
        return out;
    }

    /** An operation's 4th-axis fields: its sides (indexed), or the wrap / helix settings. */
    private rotaryFields(op: CamOperation, edit: (f: () => void) => void): HTMLElement[] {
        const rot = activeRotary(this.data.machine.rotary);
        const diameter = () =>
            row(
                "mill.rotary.wrapDiameter",
                numberField(op.wrapDiameter ?? rot?.diameter ?? 0, (v) =>
                    edit(() => (op.wrapDiameter = v > 0 && v !== rot?.diameter ? v : undefined)),
                ),
            );
        if (op.kind === "wrap4")
            return [el("div", { className: style.muted, textContent: t("mill.op.wrap4.about") }), diameter()];
        if (op.kind === "helix4")
            return [
                el(
                    "div",
                    { className: style.pair },
                    row(
                        "mill.rotary.start",
                        numberField(op.rotaryStart ?? 0, (v) => edit(() => (op.rotaryStart = v))),
                    ),
                    row(
                        "mill.rotary.end",
                        numberField(op.rotaryEnd ?? 0, (v) => edit(() => (op.rotaryEnd = v))),
                    ),
                ),
                el(
                    "div",
                    { className: style.pair },
                    row(
                        "mill.pitch",
                        numberField(op.pitch ?? 2, (v) => edit(() => (op.pitch = Math.max(0.01, v))), {
                            min: 0.01,
                        }),
                    ),
                    row(
                        "mill.rotary.starts",
                        numberField(
                            op.starts ?? 1,
                            (v) => edit(() => (op.starts = Math.max(1, Math.round(v)))),
                            {
                                min: 1,
                                step: 1,
                            },
                        ),
                    ),
                ),
                row(
                    "mill.rotary.hand",
                    select(
                        (["right", "left"] as const).map((v) => ({
                            value: v,
                            label: t(`mill.rotary.hand.${v}`),
                        })),
                        op.leftHand ? "left" : "right",
                        (v) => edit(() => (op.leftHand = v === "left" || undefined)),
                    ),
                ),
                el(
                    "div",
                    { className: style.pair },
                    row(
                        "mill.rotary.passes",
                        numberField(
                            op.passes ?? 0,
                            (v) => edit(() => (op.passes = v >= 1 ? Math.round(v) : undefined)),
                            {
                                min: 0,
                                step: 1,
                            },
                        ),
                    ),
                    row(
                        "mill.springPass",
                        checkbox(op.springPass === true, (v) => edit(() => (op.springPass = v || undefined))),
                    ),
                ),
                diameter(),
                el("div", { className: style.muted, textContent: t("mill.op.helix4.about") }),
            ];
        if (!rot) return [];
        return [
            row(
                "mill.rotary.sides",
                textField((op.indexAngles ?? [0]).join(", "), (v) =>
                    edit(() => {
                        const a = parseAngles(v);
                        op.indexAngles = a.length > 0 && !(a.length === 1 && a[0] === 0) ? a : undefined;
                    }),
                ),
            ),
        ];
    }

    /** Indexed 3+1: a 3-axis strategy cut at each of the angles. */
    private addIndexed(kind: OperationKind, angles: number[]) {
        if ((kind === "rough3d" || kind === "finish3d") && !this.data.model) {
            PubSub.default.pub("showToast", "mill.op3d.noModel" as never);
            return;
        }
        const before = this.data.operations.length;
        this.addOperation(kind);
        const op = this.data.operations[before];
        if (!op) return;
        op.indexAngles = angles.length > 0 ? angles : [0];
        this.commit();
    }

    /**
     * «Деталь на ось A»: the body centred on the rotary axis (across it and in Z), from the
     * stock's start along it; the stock made long and thick enough to hold it.
     */
    private placeOnAxis(bodyId: string, rot: RotarySettings) {
        const mesh = this.bodyMesh(bodyId);
        if (!mesh) {
            PubSub.default.pub("showToast", "mill.modelEmpty" as never);
            return;
        }
        const s = this.data.stock;
        const margin = 2;
        const start = (rot.axis === "x" ? s.minX : s.minY) + margin;
        const place = axisPlacement(mesh.position, rot.axis, start);
        this.data.model = { bodyId, shift: place.shift };
        if (rot.axis === "x") s.width = Math.max(s.width, place.length + 2 * margin);
        else s.height = Math.max(s.height, place.length + 2 * margin);
        const need = Math.ceil(2 * place.radius + 1);
        if (rot.diameter < need) this.data.machine.rotary = { ...rot, diameter: need };
        this.modelCache = undefined;
        this.commit();
        PubSub.default.pub("showToast", "mill.rotary.placed" as never, Math.ceil(2 * place.radius * 10) / 10);
    }

    private moveOp(i: number, d: number) {
        const list = this.data.operations;
        const j = i + d;
        if (j < 0 || j >= list.length) return;
        [list[i], list[j]] = [list[j], list[i]];
        this.commit();
    }

    /** A knife cut along the last shape: the job's knife (the library's one brought in if none). */
    private addKnifeCut() {
        let knife = this.data.tools.find(isKnife);
        if (!knife) {
            const n = Math.max(0, ...this.data.tools.map((x) => x.number)) + 1;
            knife = { ...defaultTools().find(isKnife)!, id: newToolId(), number: n };
            this.data.tools.push(knife);
        }
        const op = this.newOperation("profile", knife);
        Object.assign(op, { side: "on", ramp: false, depth: knifeOf(knife).cutDepth });
        this.pushOperation(op);
    }

    private addOperation(kind: OperationKind) {
        if (
            (ROTARY_OPERATION_KINDS as readonly string[]).includes(kind) &&
            !activeRotary(this.data.machine.rotary)
        ) {
            PubSub.default.pub("showToast", "mill.rotary.off" as never);
            return;
        }
        if ((kind === "rough3d" || kind === "finish3d") && !this.data.model) {
            // a 3D operation follows a body: one is read first («Распознать деталь»)
            PubSub.default.pub("showToast", "mill.op3d.noModel" as never);
            return;
        }
        const tool =
            kind === "finish3d"
                ? (this.data.tools.find((x) => x.kind === "ball") ??
                  this.data.tools.find((x) => x.kind === "flat"))
                : undefined;
        if (tool) {
            this.pushOperation(this.newOperation(kind, tool));
            return;
        }
        const plain =
            this.data.tools.find((x) =>
                kind === "drill"
                    ? x.kind === "drill"
                    : kind === "chamfer" || kind === "vcarve"
                      ? x.kind === "vbit" || x.kind === "chamfer"
                      : x.kind === "flat",
            ) ??
            this.data.tools.find((x) => !isKnife(x)) ??
            this.data.tools[0];
        const tool3 = plain;
        if (isKnife(tool3) && !knifeCanDo(kind)) {
            // only knives in the job: a pocket, drilling… cannot be done with one
            PubSub.default.pub("showToast", "mill.knife.refused" as never, t(`mill.op.${kind}`));
            return;
        }
        this.pushOperation(this.newOperation(kind, tool3));
    }

    private newOperation(kind: OperationKind, tool: CamTool | undefined): CamOperation {
        const op: CamOperation = {
            id: Id.generate(),
            name: "",
            kind,
            toolId: tool?.id ?? "",
            depth:
                kind === "rough3d" || kind === "finish3d"
                    ? this.data.stock.top - this.data.stock.bottom
                    : kind === "facing"
                      ? 0.5
                      : kind === "chamfer"
                        ? 0
                        : kind === "vcarve"
                          ? 2
                          : 3,
            side: kind === "pocket" ? "inside" : "outside",
            climb: true,
            ramp: kind === "profile" || kind === "pocket",
            allowance: kind === "rough3d" ? 0.3 : 0,
            tabs: { count: 0, width: 4, height: 1 },
            peck: kind === "drill" ? 2 : 0,
            rings: [],
            points: [],
            holeDiameter: kind === "helix" ? 8 : kind === "thread" ? 8 : undefined,
            pitch: kind === "thread" ? 1.25 : undefined,
            chamferWidth: kind === "chamfer" ? 0.5 : undefined,
            // a new pocket clears adaptively by default (turned off in its panel)
            adaptive: kind === "pocket" ? true : undefined,
        };
        const rot = activeRotary(this.data.machine.rotary);
        if (rot) this.rotaryDefaults(op, rot);
        if (kind === "rough3d" || kind === "finish3d" || kind === "helix4") return op;
        if (kind === "facing") {
            const s = rot ? sideStock(this.data.stock, rot) : this.data.stock;
            op.rings = [
                [
                    { x: s.minX, y: s.minY },
                    { x: s.minX + s.width, y: s.minY },
                    { x: s.minX + s.width, y: s.minY + s.height },
                    { x: s.minX, y: s.minY + s.height },
                ],
            ];
        } else {
            const shape = this.data.shapes.at(-1);
            if (shape) this.useShape(op, shape.id);
        }
        return op;
    }

    /** A new operation in a 4th-axis job: its depths from the stock's radius, a thread's span. */
    private rotaryDefaults(op: CamOperation, rot: RotarySettings) {
        const R = rot.diameter / 2;
        const s = this.data.stock;
        if (op.kind === "rough3d" || op.kind === "finish3d") op.depth = R;
        if (op.kind === "wrap4") op.depth = 0.5;
        if (op.kind === "helix4") {
            const start = rot.axis === "x" ? s.minX : s.minY;
            const length = rot.axis === "x" ? s.width : s.height;
            Object.assign(op, {
                depth: 1,
                pitch: 2,
                starts: 1,
                passes: 4,
                rotaryStart: start,
                rotaryEnd: start + Math.min(20, length),
            });
        }
    }

    private pushOperation(op: CamOperation) {
        this.data.operations.push(op);
        this.selected = op.id;
        this.commit();
    }

    private useShape(op: CamOperation, shapeId: string) {
        const shape = this.data.shapes.find((s) => s.id === shapeId);
        op.shapeId = shapeId;
        if (!shape) return;
        op.rings = shape.rings.map((r) => r.map((p) => ({ ...p })));
        op.points = POINT_KINDS.includes(op.kind)
            ? shape.points.length > 0
                ? shape.points.map((p) => ({ ...p }))
                : shape.rings
                      .filter((r) => Math.abs(ringArea(r)) > 0)
                      .map((r) => ({
                          x: r.reduce((s, p) => s + p.x, 0) / r.length,
                          y: r.reduce((s, p) => s + p.y, 0) / r.length,
                      }))
            : [];
    }

    private opEditor(op: CamOperation): HTMLElement[] {
        const edit = (f: () => void) => {
            f();
            this.commit();
        };
        const tool = this.data.tools.find((x) => x.id === op.toolId);
        const knife = isKnife(tool);
        // a knife is offered only where it can cut (outlines, lines), never for a pocket or a hole
        const tools = this.data.tools.filter((x) => knifeCanDo(op.kind) || !isKnife(x) || x.id === op.toolId);
        const optional = (
            key: string,
            value: number | undefined,
            fallback: number | undefined,
            set: (v: number | undefined) => void,
        ) =>
            row(
                key,
                numberField(value ?? fallback ?? 0, (v) => edit(() => set(v > 0 ? v : undefined)), {
                    min: 0,
                }),
            );
        const rows: HTMLElement[] = [
            row(
                "mill.name",
                Object.assign(el("input", { type: "text", value: op.name }), {
                    onchange: (e: Event) => edit(() => (op.name = (e.target as HTMLInputElement).value)),
                }),
            ),
            row(
                "mill.tool",
                select(
                    tools.map((x) => ({ value: x.id, label: `T${x.number} ${x.name}` })),
                    op.toolId,
                    (v) => edit(() => (op.toolId = v)),
                ),
            ),
        ];
        if (knife)
            rows.push(
                el("div", {
                    className: knifeCanDo(op.kind) ? style.muted : style.warning,
                    textContent: knifeCanDo(op.kind)
                        ? `✂ ${t("mill.knife.hint")}`
                        : `⚠ ${t("mill.knife.refused", t(`mill.op.${op.kind}`))}`,
                }),
            );
        if (op.kind !== "facing" && op.kind !== "rough3d" && op.kind !== "finish3d" && op.kind !== "helix4")
            rows.push(
                row(
                    "mill.shape",
                    select(
                        [
                            { value: "", label: "—" },
                            ...this.data.shapes.map((s) => ({ value: s.id, label: s.name })),
                        ],
                        op.shapeId ?? "",
                        (v) => edit(() => this.useShape(op, v)),
                    ),
                ),
            );
        rows.push(
            row(
                "mill.depth",
                numberField(op.depth, (v) => edit(() => (op.depth = Math.max(0, v))), { min: 0 }),
            ),
        );
        rows.push(...this.rotaryFields(op, edit));
        if (op.kind === "rough3d" || op.kind === "finish3d") {
            rows.push(
                el("div", { className: style.muted, textContent: t("mill.op3d.from") }),
                row(
                    "mill.allowance3d",
                    numberField(op.allowance, (v) => edit(() => (op.allowance = Math.max(0, v))), { min: 0 }),
                ),
            );
            if (op.kind === "rough3d")
                rows.push(
                    row(
                        "mill.ramp",
                        checkbox(op.ramp, (v) => edit(() => (op.ramp = v))),
                    ),
                );
            else
                rows.push(
                    row(
                        "mill.alongY",
                        checkbox(op.alongY === true, (v) => edit(() => (op.alongY = v || undefined))),
                    ),
                );
        }
        if (op.kind === "profile" || op.kind === "chamfer")
            rows.push(
                row(
                    "mill.side",
                    select(
                        PROFILE_SIDES.map((s) => ({ value: s, label: t(`mill.side.${s}`) })),
                        op.side,
                        (v) => edit(() => (op.side = v)),
                    ),
                ),
            );
        if (
            !knife &&
            (op.kind === "profile" || op.kind === "pocket" || op.kind === "chamfer" || op.kind === "vcarve")
        )
            rows.push(
                row(
                    "mill.climb",
                    checkbox(op.climb, (v) => edit(() => (op.climb = v))),
                ),
            );
        // a pocket's roughing: adaptive clearing instead of rings (a finishing has none)
        if (!knife && op.kind === "pocket" && op.finishOnly !== true) {
            const adaptive = row(
                "mill.adaptive",
                checkbox(op.adaptive === true, (v) => edit(() => (op.adaptive = v || undefined))),
            );
            adaptive.title = t("mill.adaptive.hint");
            rows.push(adaptive);
        }
        if (knife && op.kind === "profile")
            rows.push(
                row(
                    "mill.knife.allowance",
                    numberField(op.allowance, (v) => edit(() => (op.allowance = Math.max(0, v))), { min: 0 }),
                ),
            );
        else if (op.kind === "profile" || op.kind === "pocket")
            rows.push(
                row(
                    "mill.ramp",
                    checkbox(op.ramp, (v) => edit(() => (op.ramp = v))),
                ),
                row(
                    "mill.allowance",
                    numberField(op.allowance, (v) => edit(() => (op.allowance = Math.max(0, v))), { min: 0 }),
                ),
                row(
                    "mill.finishPasses",
                    numberField(
                        op.finishPasses ?? 0,
                        (v) => edit(() => (op.finishPasses = Math.max(0, Math.min(10, Math.round(v))))),
                        { min: 0, step: 1 },
                    ),
                ),
            );
        if (!knife && (op.kind === "profile" || op.kind === "pocket"))
            rows.push(
                row(
                    "mill.startDepth",
                    numberField(
                        op.startDepth ?? 0,
                        (v) => edit(() => (op.startDepth = v > 0 ? v : undefined)),
                        {
                            min: 0,
                        },
                    ),
                ),
            );
        if (!knife && (op.kind === "profile" || op.kind === "pocket") && (op.finishPasses ?? 0) > 0)
            rows.push(
                row(
                    "mill.floorAllowance",
                    numberField(
                        op.floorAllowance ?? 0,
                        (v) => edit(() => (op.floorAllowance = Math.max(0, v))),
                        { min: 0 },
                    ),
                ),
                row(
                    "mill.springPass",
                    checkbox(op.springPass === true, (v) => edit(() => (op.springPass = v || undefined))),
                ),
                row(
                    "mill.finishOnly",
                    checkbox(op.finishOnly === true, (v) => edit(() => (op.finishOnly = v || undefined))),
                ),
            );
        if (op.kind === "profile" && !knife)
            rows.push(
                el(
                    "div",
                    { className: style.pair },
                    row(
                        "mill.tabs.count",
                        numberField(
                            op.tabs.count,
                            (v) => edit(() => (op.tabs.count = Math.max(0, Math.round(v)))),
                            { min: 0, step: 1 },
                        ),
                    ),
                    row(
                        "mill.tabs.width",
                        numberField(op.tabs.width, (v) => edit(() => (op.tabs.width = v))),
                    ),
                    row(
                        "mill.tabs.height",
                        numberField(op.tabs.height, (v) => edit(() => (op.tabs.height = v))),
                    ),
                ),
            );
        if (op.kind === "drill")
            rows.push(
                row(
                    "mill.peck",
                    numberField(op.peck, (v) => edit(() => (op.peck = Math.max(0, v)))),
                ),
            );
        if (op.kind === "helix" || op.kind === "thread")
            rows.push(
                row(
                    "mill.hole",
                    numberField(op.holeDiameter ?? 8, (v) => edit(() => (op.holeDiameter = v))),
                ),
            );
        if (op.kind === "thread")
            rows.push(
                row(
                    "mill.pitch",
                    numberField(op.pitch ?? 1.25, (v) => edit(() => (op.pitch = v))),
                ),
            );
        if (op.kind === "chamfer")
            rows.push(
                row(
                    "mill.chamferWidth",
                    numberField(op.chamferWidth ?? 0.5, (v) => edit(() => (op.chamferWidth = v))),
                ),
            );
        rows.push(
            heading("mill.cutting"),
            el(
                "div",
                { className: style.pair },
                ...(knife ? [] : [optional("mill.rpm", op.rpm, tool?.rpm, (v) => (op.rpm = v))]),
                optional("mill.feed", op.feed, tool?.feed, (v) => (op.feed = v)),
            ),
            el(
                "div",
                { className: style.pair },
                optional("mill.plunge", op.plunge, tool?.plunge, (v) => (op.plunge = v)),
                optional("mill.stepDown", op.stepDown, tool?.stepDown, (v) => (op.stepDown = v)),
                ...(knife
                    ? []
                    : [optional("mill.stepOver", op.stepOver, tool?.stepOver, (v) => (op.stepOver = v))]),
            ),
            el(
                "div",
                { className: style.buttons },
                button(op.hidden ? "mill.enable" : "mill.disable", () =>
                    edit(() => (op.hidden = op.hidden ? undefined : true)),
                ),
                button("mill.delete", () => {
                    this.data.operations = this.data.operations.filter((x) => x.id !== op.id);
                    this.selected = undefined;
                    this.commit();
                }),
            ),
        );
        return rows;
    }

    private toolsPanel(): HTMLElement[] {
        // the material: its cutting data put into every tool (rpm, feeds, depth, step-over)
        let material = this.data.material ?? "aluminium";
        const out: HTMLElement[] = [
            heading("mill.material"),
            el(
                "div",
                { className: style.pair },
                select(
                    MATERIALS.map((m) => ({ value: m.id, label: t(`mill.material.${m.id}`) })),
                    material,
                    (v) => (material = v),
                ),
                button("mill.material.apply", () => {
                    const preset = MATERIALS.find((m) => m.id === material);
                    if (!preset) return;
                    const limits = {
                        minRpm: 1000,
                        maxRpm: this.data.vfd.enabled ? this.data.vfd.maxRpm : 24000,
                        maxFeed: Math.max(500, this.data.machine.rapidFeed),
                    };
                    for (const tool of this.data.tools) {
                        const d = cuttingData(tool, preset, limits);
                        if (d) Object.assign(tool, d);
                    }
                    this.data.material = material;
                    this.commit();
                    PubSub.default.pub(
                        "showToast",
                        "mill.material.applied" as never,
                        t(`mill.material.${material}`),
                    );
                }),
            ),
            el("div", { className: style.muted, textContent: t("mill.material.hint") }),
            heading("mill.panel.tools"),
            el(
                "div",
                { className: style.buttons },
                button("mill.tools.add", () => {
                    const n = Math.max(0, ...this.data.tools.map((x) => x.number)) + 1;
                    this.data.tools.push({
                        ...this.data.tools[0],
                        id: newToolId(),
                        number: n,
                        name: `${t("mill.tool")} ${n}`,
                    });
                    this.commit();
                }),
                button(
                    "mill.tools.save",
                    () => {
                        storeTools(this.data.tools);
                        PubSub.default.pub("showToast", "mill.tools.saved" as never);
                    },
                    "mill.tools.save.hint",
                ),
                button(
                    "mill.tools.load",
                    () => {
                        this.data.tools = loadTools();
                        this.commit();
                    },
                    "mill.tools.load.hint",
                ),
            ),
        ];
        for (const tool of this.data.tools) {
            const edit = (f: (x: CamTool) => void) => {
                f(tool);
                this.commit();
            };
            const num = (key: string, get: (x: CamTool) => number, set: (x: CamTool, v: number) => void) =>
                row(
                    key,
                    numberField(get(tool), (v) => edit((x) => set(x, v)), { min: 0 }),
                );
            out.push(
                el(
                    "h3",
                    { className: style.toolHead },
                    toolPicture(toolIconSvg(tool, 20), style.toolIcon),
                    `T${tool.number} ${tool.name}`,
                ),
                Object.assign(toolPicture(toolSvg(tool, { width: 180, height: 170 }), style.toolProfile), {
                    title: t("mill.tool.profile"),
                }),
                row(
                    "mill.name",
                    Object.assign(el("input", { type: "text", value: tool.name }), {
                        onchange: (e: Event) => edit((x) => (x.name = (e.target as HTMLInputElement).value)),
                    }),
                ),
                el(
                    "div",
                    { className: style.pair },
                    num(
                        "mill.tool.number",
                        (x) => x.number,
                        (x, v) => (x.number = Math.round(v)),
                    ),
                    row(
                        "mill.tool.kind",
                        select(
                            TOOL_KINDS.map((k) => ({ value: k, label: t(`mill.tool.kind.${k}`) })),
                            tool.kind,
                            (v) =>
                                edit((x) => {
                                    x.kind = v;
                                    if (v === "knife") x.knife ??= defaultKnife();
                                }),
                        ),
                    ),
                ),
                ...(isKnife(tool) ? this.knifeFields(tool, edit, num) : this.cutterFields(num)),
                el(
                    "div",
                    { className: style.buttons },
                    button("mill.delete", () => {
                        if (this.data.tools.length <= 1) return;
                        this.data.tools = this.data.tools.filter((x) => x.id !== tool.id);
                        this.commit();
                    }),
                ),
            );
        }
        return out;
    }

    /** A milling cutter's fields: its size and shape, its cutting data. */
    private cutterFields(num: ToolField): HTMLElement[] {
        return [
            el(
                "div",
                { className: style.pair },
                num(
                    "mill.tool.diameter",
                    (x) => x.diameter,
                    (x, v) => (x.diameter = Math.max(0.01, v)),
                ),
                num(
                    "mill.tool.flutes",
                    (x) => x.flutes,
                    (x, v) => (x.flutes = Math.max(1, Math.round(v))),
                ),
                num(
                    "mill.tool.fluteLength",
                    (x) => x.fluteLength,
                    (x, v) => (x.fluteLength = v),
                ),
            ),
            el(
                "div",
                { className: style.pair },
                num(
                    "mill.tool.angle",
                    (x) => x.angle,
                    (x, v) => (x.angle = v),
                ),
                num(
                    "mill.tool.corner",
                    (x) => x.cornerRadius,
                    (x, v) => (x.cornerRadius = v),
                ),
            ),
            el(
                "div",
                { className: style.pair },
                num(
                    "mill.rpm",
                    (x) => x.rpm,
                    (x, v) => (x.rpm = v),
                ),
                num(
                    "mill.feed",
                    (x) => x.feed,
                    (x, v) => (x.feed = v),
                ),
                num(
                    "mill.plunge",
                    (x) => x.plunge,
                    (x, v) => (x.plunge = v),
                ),
            ),
            el(
                "div",
                { className: style.pair },
                num(
                    "mill.stepDown",
                    (x) => x.stepDown,
                    (x, v) => (x.stepDown = v),
                ),
                num(
                    "mill.stepOver",
                    (x) => x.stepOver,
                    (x, v) => (x.stepOver = v),
                ),
            ),
        ];
    }

    /**
     * A drag knife's fields: the blade's offset, the cut depth, the overcut, the corners — and its
     * feeds and passes; no size, no shape, no rpm (it never turns).
     */
    private knifeFields(
        tool: CamTool,
        edit: (f: (x: CamTool) => void) => void,
        num: ToolField,
    ): HTMLElement[] {
        const knife = (x: CamTool) => {
            x.knife ??= defaultKnife();
            return x.knife;
        };
        const k = knifeOf(tool);
        return [
            el("div", { className: style.muted, textContent: `✂ ${t("mill.knife.toolHint")}` }),
            el(
                "div",
                { className: style.pair },
                num(
                    "mill.knife.offset",
                    () => k.offset,
                    (x, v) => (knife(x).offset = Math.max(0, v)),
                ),
                num(
                    "mill.knife.cutDepth",
                    () => k.cutDepth,
                    (x, v) => (knife(x).cutDepth = Math.max(0, v)),
                ),
                num(
                    "mill.knife.overcut",
                    () => k.overcut,
                    (x, v) => (knife(x).overcut = Math.max(0, v)),
                ),
            ),
            el(
                "div",
                { className: style.pair },
                num(
                    "mill.knife.cornerAngle",
                    () => k.cornerAngle,
                    (x, v) => (knife(x).cornerAngle = Math.max(0, Math.min(179, v))),
                ),
                row(
                    "mill.knife.corners",
                    select(
                        (["loop", "lift"] as const).map((v) => ({
                            value: v,
                            label: t(`mill.knife.corners.${v}`),
                        })),
                        k.corners,
                        (v) => edit((x) => (knife(x).corners = v)),
                    ),
                ),
            ),
            el(
                "div",
                { className: style.pair },
                num(
                    "mill.feed",
                    (x) => x.feed,
                    (x, v) => (x.feed = v),
                ),
                num(
                    "mill.plunge",
                    (x) => x.plunge,
                    (x, v) => (x.plunge = v),
                ),
                num(
                    "mill.stepDown",
                    (x) => x.stepDown,
                    (x, v) => (x.stepDown = v),
                ),
            ),
        ];
    }

    private machinePanel(): HTMLElement[] {
        const m = this.data.machine;
        const s = this.data.stock;
        const edit = (f: () => void) => {
            f();
            this.commit();
        };
        return [
            row(
                "mill.stationAddress",
                textField(localStorage.getItem("kern3d.station.address") ?? "", (v) =>
                    localStorage.setItem("kern3d.station.address", v.trim()),
                ),
            ),
            heading("mill.stock"),
            el(
                "div",
                { className: style.pair },
                row(
                    "mill.stock.width",
                    numberField(s.width, (v) => edit(() => (s.width = Math.max(1, v)))),
                ),
                row(
                    "mill.stock.height",
                    numberField(s.height, (v) => edit(() => (s.height = Math.max(1, v)))),
                ),
                row(
                    "mill.stock.thickness",
                    numberField(-s.bottom, (v) => edit(() => (s.bottom = -Math.abs(v)))),
                ),
            ),
            el(
                "div",
                { className: style.pair },
                row(
                    "mill.stock.x",
                    numberField(s.minX, (v) => edit(() => (s.minX = v))),
                ),
                row(
                    "mill.stock.y",
                    numberField(s.minY, (v) => edit(() => (s.minY = v))),
                ),
            ),
            el("div", { className: style.muted, textContent: t("mill.stock.hint") }),
            heading("mill.cnc"),
            el(
                "div",
                { className: style.buttons },
                button("cnc.open", () => this.setMode("control")),
            ),
            heading("mill.machine"),
            row(
                "mill.post",
                select(
                    POST_KINDS.map((p) => ({ value: p, label: t(`mill.post.${p}`) })),
                    m.post,
                    (v) => edit(() => (m.post = v)),
                ),
            ),
            row(
                "mill.toolChange",
                select(
                    (["pause", "m6"] as const).map((v) => ({ value: v, label: t(`mill.toolChange.${v}`) })),
                    m.toolChange,
                    (v) => edit(() => (m.toolChange = v)),
                ),
            ),
            row(
                "mill.air",
                select(
                    (["off", "m7", "m8"] as const).map((v) => ({ value: v, label: t(`mill.air.${v}`) })),
                    m.air,
                    (v) => edit(() => (m.air = v)),
                ),
            ),
            el(
                "div",
                { className: style.pair },
                row(
                    "mill.safeZ",
                    numberField(m.heights.safeZ, (v) => edit(() => (m.heights.safeZ = v))),
                ),
                row(
                    "mill.clearance",
                    numberField(m.heights.clearance, (v) => edit(() => (m.heights.clearance = v))),
                ),
                row(
                    "mill.arcs",
                    checkbox(m.arcs !== false, (v) => edit(() => (m.arcs = v))),
                ),
                row(
                    "mill.stayDown",
                    checkbox(m.heights.stayDown !== false, (v) => edit(() => (m.heights.stayDown = v))),
                ),
            ),
            el(
                "div",
                { className: style.pair },
                row(
                    "mill.spindleDelay",
                    numberField(m.spindleDelay, (v) => edit(() => (m.spindleDelay = Math.max(0, v)))),
                ),
                row(
                    "mill.rapidFeed",
                    numberField(m.rapidFeed, (v) => edit(() => (m.rapidFeed = Math.max(1, v)))),
                ),
            ),
            ...this.rotaryPanel(),
        ];
    }

    /** «4-я ось (A)»: the chuck on the table — on / off, along X or Y, the stock's diameter, A's sign, feed mode. */
    private rotaryPanel(): HTMLElement[] {
        const m = this.data.machine;
        const r = m.rotary ?? defaultRotary();
        const edit = (f: (r: RotarySettings) => void) => {
            f(r);
            m.rotary = r;
            this.commit();
        };
        const out: HTMLElement[] = [
            heading("mill.rotary"),
            row(
                "mill.rotary.enabled",
                checkbox(r.enabled, (v) => edit((x) => (x.enabled = v))),
            ),
        ];
        if (!r.enabled) {
            out.push(el("div", { className: style.muted, textContent: t("mill.rotary.hint") }));
            return out;
        }
        out.push(
            el(
                "div",
                { className: style.pair },
                row(
                    "mill.rotary.axis",
                    select(
                        (["x", "y"] as const).map((v) => ({ value: v, label: t(`mill.rotary.axis.${v}`) })),
                        r.axis,
                        (v) => edit((x) => (x.axis = v)),
                    ),
                ),
                row(
                    "mill.rotary.diameter",
                    numberField(r.diameter, (v) => edit((x) => (x.diameter = Math.max(0.1, v))), {
                        min: 0.1,
                    }),
                ),
            ),
            row(
                "mill.rotary.feedMode",
                select(
                    (["g93", "g94"] as const).map((v) => ({
                        value: v,
                        label: t(`mill.rotary.feedMode.${v}`),
                    })),
                    r.feedMode ?? "g93",
                    (v) => edit((x) => (x.feedMode = v)),
                ),
            ),
            row(
                "mill.rotary.reverse",
                checkbox(r.reverse === true, (v) => edit((x) => (x.reverse = v || undefined))),
            ),
            el("div", { className: style.muted, textContent: t("mill.rotary.zero") }),
        );
        return out;
    }

    private spindlePanel(): HTMLElement[] {
        const v = this.data.vfd;
        const edit = (f: () => void) => {
            f();
            this.commit();
            if (this.vfd) this.vfd.settings = v;
        };
        let rpm = 12000;
        const connected = this.vfd !== undefined;
        return [
            heading("mill.vfd"),
            el("div", { className: style.muted, textContent: t("mill.vfd.hint") }),
            row(
                "mill.vfd.enabled",
                checkbox(v.enabled, (x) => edit(() => (v.enabled = x))),
            ),
            row(
                "mill.vfd.preset",
                select(
                    [
                        { value: "", label: "—" },
                        ...Object.keys(VFD_PRESETS).map((k) => ({ value: k, label: k })),
                    ],
                    "",
                    (k) => edit(() => Object.assign(v, VFD_PRESETS[k] ?? {})),
                ),
            ),
            row(
                "mill.vfd.protocol",
                select(
                    (["huanyang", "modbus"] as const).map((p) => ({
                        value: p,
                        label: t(`mill.vfd.protocol.${p}`),
                    })),
                    v.protocol,
                    (x) => edit(() => (v.protocol = x)),
                ),
            ),
            el(
                "div",
                { className: style.pair },
                row(
                    "mill.vfd.address",
                    numberField(v.address, (x) => edit(() => (v.address = Math.round(x))), {
                        min: 1,
                        step: 1,
                    }),
                ),
                row(
                    "mill.vfd.baud",
                    numberField(v.baudRate, (x) => edit(() => (v.baudRate = Math.round(x))), { step: 1 }),
                ),
            ),
            el(
                "div",
                { className: style.pair },
                row(
                    "mill.vfd.maxRpm",
                    numberField(v.maxRpm, (x) => edit(() => (v.maxRpm = x))),
                ),
                row(
                    "mill.vfd.maxHz",
                    numberField(v.maxHz, (x) => edit(() => (v.maxHz = x))),
                ),
                row(
                    "mill.vfd.minRpm",
                    numberField(v.minRpm, (x) => edit(() => (v.minRpm = x))),
                ),
            ),
            ...(v.protocol === "modbus"
                ? [
                      el(
                          "div",
                          { className: style.pair },
                          row(
                              "mill.vfd.controlReg",
                              numberField(
                                  v.controlRegister,
                                  (x) => edit(() => (v.controlRegister = Math.round(x))),
                                  { step: 1 },
                              ),
                          ),
                          row(
                              "mill.vfd.freqReg",
                              numberField(
                                  v.frequencyRegister,
                                  (x) => edit(() => (v.frequencyRegister = Math.round(x))),
                                  { step: 1 },
                              ),
                          ),
                          row(
                              "mill.vfd.scale",
                              numberField(v.frequencyScale, (x) => edit(() => (v.frequencyScale = x))),
                          ),
                      ),
                      el(
                          "div",
                          { className: style.pair },
                          row(
                              "mill.vfd.fwd",
                              numberField(v.runForward, (x) => edit(() => (v.runForward = Math.round(x))), {
                                  step: 1,
                              }),
                          ),
                          row(
                              "mill.vfd.rev",
                              numberField(v.runReverse, (x) => edit(() => (v.runReverse = Math.round(x))), {
                                  step: 1,
                              }),
                          ),
                          row(
                              "mill.vfd.stopValue",
                              numberField(v.stop, (x) => edit(() => (v.stop = Math.round(x))), { step: 1 }),
                          ),
                      ),
                  ]
                : []),
            heading("mill.vfd.test"),
            row(
                "mill.rpm",
                numberField(rpm, (x) => (rpm = x)),
            ),
            el(
                "div",
                { className: style.buttons },
                connected
                    ? button("mill.vfd.disconnect", () => void this.disconnectVfd())
                    : button("mill.vfd.connect", () => void this.connectVfd()),
                button("mill.vfd.run", () => void this.vfd?.run(rpm)),
                button("mill.vfd.stop", () => void this.vfd?.stop()),
                button("mill.vfd.read", async () => {
                    const r = await this.vfd?.readRpm();
                    PubSub.default.pub("showToast", "mill.vfd.speed" as never, r ?? "—");
                }),
            ),
            el("div", {
                className: style.muted,
                textContent: `${t("mill.vfd.frames")}: ${commandFrames(v, { kind: "run", rpm })
                    .map((f) => [...f].map((b) => b.toString(16).padStart(2, "0")).join(" "))
                    .join(" | ")}`,
            }),
        ];
    }

    /** The RS485 adapter's serial port, bytes in and out with a time limit per reply. */
    private async connectVfd() {
        const serial = (navigator as unknown as { serial?: { requestPort(): Promise<any> } }).serial;
        if (!serial) {
            PubSub.default.pub("showToast", "mill.vfd.noSerial" as never);
            return;
        }
        try {
            const port = await serial.requestPort();
            await port.open({ baudRate: this.data.vfd.baudRate, dataBits: 8, stopBits: 1, parity: "none" });
            const writer = port.writable.getWriter();
            const reader = port.readable.getReader();
            let buffer: number[] = [];
            let waiting: (() => void) | undefined;
            void (async () => {
                for (;;) {
                    const { value, done } = await reader
                        .read()
                        .catch(() => ({ value: undefined, done: true }));
                    if (done) break;
                    if (value) buffer.push(...value);
                    waiting?.();
                }
            })();
            const transport: VfdTransport = {
                write: async (bytes) => {
                    buffer = [];
                    await writer.write(bytes);
                },
                read: (ms) =>
                    new Promise((resolve) => {
                        const timer = setTimeout(() => {
                            waiting = undefined;
                            resolve(buffer.length > 0 ? Uint8Array.from(buffer) : undefined);
                        }, ms);
                        waiting = () => {
                            if (buffer.length >= 7) {
                                clearTimeout(timer);
                                waiting = undefined;
                                resolve(Uint8Array.from(buffer));
                            }
                        };
                    }),
            };
            this.vfd = new VfdSpindle(transport, this.data.vfd);
            this.vfdPort = {
                close: async () => {
                    reader.releaseLock();
                    writer.releaseLock();
                    await port.close();
                },
            };
            this.render();
        } catch (e) {
            PubSub.default.pub("showToast", "mill.vfd.failed" as never, String(e));
        }
    }

    private async disconnectVfd() {
        await this.vfd?.stop().catch(() => {});
        await this.vfdPort?.close().catch(() => {});
        this.vfd = undefined;
        this.vfdPort = undefined;
        this.render();
    }

    /** Called by the undo stack: the job replaced under us. */
    reload() {
        this.data = parseMillJob(this.node.content);
        this.render();
        this.schedule();
    }
}
