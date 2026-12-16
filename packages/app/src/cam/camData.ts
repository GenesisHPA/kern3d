// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    I18n,
    type IDocument,
    Id,
    Node,
    NodeUtils,
    serializable,
    serialize,
    Transaction,
} from "@chili3d/core";
import { defaultMillMachine, type MillMachine, POST_KINDS } from "./camGcode";
import { type CamTool, defaultTools, parseTool } from "./camTools";
import type { Pt } from "./offset";
import { parseRotary } from "./rotary";
import type { Stock } from "./simulate";
import { type CamOperation, OPERATION_KINDS, PROFILE_SIDES, ROTARY_OPERATION_KINDS } from "./toolpath";
import { defaultVfd, type VfdSettings } from "./vfd";

/** A milling job: the stock, the operations in order, the tools they use, the machine. */
export interface MillJob {
    version: 1;
    stock: Stock;
    operations: CamOperation[];
    tools: CamTool[];
    machine: MillMachine;
    vfd: VfdSettings & { enabled: boolean };
    /** Shapes brought in (SVG, the model): named outlines operations take their geometry from. */
    shapes: { id: string; name: string; rings: Pt[][]; points: Pt[] }[];
    /** The material the tools' cutting data were set for (materials.ts). */
    material?: string;
    /** The body the job was read from (shown on the stock): its id and where it was moved to. */
    model?: { bodyId: string; shift: [number, number, number]; flip?: boolean };
}

export function defaultMillJob(): MillJob {
    return {
        version: 1,
        stock: { minX: 0, minY: 0, width: 100, height: 100, top: 0, bottom: -10 },
        operations: [],
        tools: defaultTools(),
        machine: defaultMillMachine(),
        vfd: { ...defaultVfd(), enabled: false },
        shapes: [],
    };
}

function num(v: unknown, d: number): number {
    return typeof v === "number" && Number.isFinite(v) ? v : d;
}

function pts(raw: unknown): Pt[] {
    return Array.isArray(raw)
        ? raw.filter((p) => Number.isFinite(p?.x) && Number.isFinite(p?.y)).map((p) => ({ x: p.x, y: p.y }))
        : [];
}

export function parseOperation(raw: any): CamOperation | undefined {
    if (raw === null || typeof raw !== "object") return undefined;
    const opt = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
    return {
        id: typeof raw.id === "string" ? raw.id : Id.generate(),
        name: typeof raw.name === "string" ? raw.name : "",
        kind:
            OPERATION_KINDS.includes(raw.kind) || ROTARY_OPERATION_KINDS.includes(raw.kind)
                ? raw.kind
                : "profile",
        toolId: typeof raw.toolId === "string" ? raw.toolId : "",
        depth: Math.max(0, num(raw.depth, 3)),
        stepDown: opt(raw.stepDown),
        stepOver: opt(raw.stepOver),
        feed: opt(raw.feed),
        plunge: opt(raw.plunge),
        rpm: opt(raw.rpm),
        side: PROFILE_SIDES.includes(raw.side) ? raw.side : "outside",
        climb: raw.climb !== false,
        ramp: raw.ramp === true,
        allowance: num(raw.allowance, 0),
        finishPasses: opt(raw.finishPasses),
        floorAllowance: opt(raw.floorAllowance),
        springPass: raw.springPass === true ? true : undefined,
        adaptive: raw.adaptive === true ? true : undefined,
        startDepth: opt(raw.startDepth),
        alongY: raw.alongY === true ? true : undefined,
        finishOnly: raw.finishOnly === true ? true : undefined,
        onSurface: raw.onSurface === true ? true : undefined,
        cusp: opt(raw.cusp),
        band: opt(raw.band),
        roughBefore:
            raw.roughBefore && typeof raw.roughBefore.diameter === "number"
                ? {
                      diameter: raw.roughBefore.diameter,
                      allowance: num(raw.roughBefore.allowance, 0.3),
                      stepDown: num(raw.roughBefore.stepDown, 1),
                  }
                : undefined,
        tabs: {
            count: Math.max(0, Math.round(num(raw.tabs?.count, 0))),
            width: num(raw.tabs?.width, 4),
            height: num(raw.tabs?.height, 1),
        },
        peck: Math.max(0, num(raw.peck, 0)),
        rings: Array.isArray(raw.rings) ? raw.rings.map(pts) : [],
        points: pts(raw.points),
        hidden: raw.hidden === true ? true : undefined,
        holeDiameter: opt(raw.holeDiameter),
        pitch: opt(raw.pitch),
        chamferWidth: opt(raw.chamferWidth),
        shapeId: typeof raw.shapeId === "string" ? raw.shapeId : undefined,
        indexAngles: Array.isArray(raw.indexAngles)
            ? raw.indexAngles.filter((v: unknown) => typeof v === "number" && Number.isFinite(v))
            : undefined,
        wrapDiameter: opt(raw.wrapDiameter),
        rotaryStart: opt(raw.rotaryStart),
        rotaryEnd: opt(raw.rotaryEnd),
        starts: opt(raw.starts),
        leftHand: raw.leftHand === true ? true : undefined,
        passes: opt(raw.passes),
    } as CamOperation;
}

export function parseMillJob(json: string | undefined): MillJob {
    const base = defaultMillJob();
    if (json === undefined || json === "") return base;
    try {
        const raw = JSON.parse(json);
        const tools = Array.isArray(raw?.tools)
            ? raw.tools.map(parseTool).filter((t: CamTool | undefined) => t !== undefined)
            : base.tools;
        const m = raw?.machine ?? {};
        return {
            version: 1,
            stock: {
                minX: num(raw?.stock?.minX, 0),
                minY: num(raw?.stock?.minY, 0),
                width: Math.max(1, num(raw?.stock?.width, 100)),
                height: Math.max(1, num(raw?.stock?.height, 100)),
                top: 0,
                bottom: -Math.abs(num(raw?.stock?.bottom, -10)),
            },
            operations: Array.isArray(raw?.operations)
                ? raw.operations.map(parseOperation).filter((o: CamOperation | undefined) => o !== undefined)
                : [],
            tools,
            machine: {
                ...base.machine,
                toolChange: m.toolChange === "m6" ? "m6" : "pause",
                post: POST_KINDS.includes(m.post) ? m.post : "grbl",
                air: m.air === "m7" || m.air === "m8" ? m.air : "off",
                spindleDelay: num(m.spindleDelay, base.machine.spindleDelay),
                rapidFeed: num(m.rapidFeed, base.machine.rapidFeed),
                heights: {
                    safeZ: num(m.heights?.safeZ, base.machine.heights.safeZ),
                    clearance: num(m.heights?.clearance, base.machine.heights.clearance),
                    stayDown: m.heights?.stayDown !== false,
                },
                width: num(m.width, base.machine.width),
                depth: num(m.depth, base.machine.depth),
                height: num(m.height, base.machine.height),
                coolant: m.coolant === true,
                arcs: m.arcs !== false,
                rotary: parseRotary(m.rotary),
            },
            vfd: { ...base.vfd, ...(typeof raw?.vfd === "object" ? raw.vfd : {}) },
            shapes: Array.isArray(raw?.shapes)
                ? raw.shapes.map((s: any) => ({
                      id: typeof s?.id === "string" ? s.id : Id.generate(),
                      name: typeof s?.name === "string" ? s.name : "",
                      rings: Array.isArray(s?.rings) ? s.rings.map(pts) : [],
                      points: pts(s?.points),
                  }))
                : [],
            material: typeof raw?.material === "string" ? raw.material : undefined,
            model:
                typeof raw?.model?.bodyId === "string" &&
                Array.isArray(raw.model.shift) &&
                raw.model.shift.length === 3 &&
                raw.model.shift.every((v: unknown) => typeof v === "number" && Number.isFinite(v))
                    ? {
                          bodyId: raw.model.bodyId,
                          shift: raw.model.shift,
                          flip: raw.model.flip === true ? true : undefined,
                      }
                    : undefined,
        };
    } catch {
        return base;
    }
}

/** A milling job in the document tree, as one JSON string (one undo step per edit). */
@serializable()
export class MillNode extends Node {
    get icon(): string {
        return "icon-layer-group";
    }

    constructor(options: { document: IDocument; name: string; id?: string; content?: string }) {
        super(options.document, options.name, options.id ?? Id.generate());
        this.setPrivateValue("content", options.content ?? JSON.stringify(defaultMillJob()));
    }

    @serialize()
    get content(): string {
        return this.getPrivateValue("content");
    }
    set content(value: string) {
        this.setProperty("content", value);
    }

    get data(): MillJob {
        return parseMillJob(this.content);
    }

    protected onVisibleChanged(): void {}

    protected onParentVisibleChanged(): void {}
}

export function newMillJob(document: IDocument): MillNode {
    const name = NodeUtils.generateName(document, I18n.translate("mill.defaultName"));
    const node = new MillNode({ document, name });
    Transaction.execute(document, "mill.create", () => document.modelManager.addNode(node));
    return node;
}
