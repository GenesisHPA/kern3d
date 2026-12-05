// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { Bounds, Pt } from "./geometry";
import style from "./laserEditor.module.css";
import { el, t } from "./laserUi";

/**
 * The laser editor's view: what part of the bed the work area shows (an SVG viewBox in the
 * flipped world's coordinates: x as the bed's, y the bed's negated). Only the view — nothing
 * here ever reaches the job or its program.
 */
export interface ViewBox {
    x: number;
    y: number;
    w: number;
    h: number;
}

/** One step of the «+» / «−» buttons and keys. */
export const ZOOM_STEP = 1.4;
/** One notch of the wheel. */
export const WHEEL_STEP = 1.15;
/** The closest view: this many millimetres across the shorter side. */
export const MIN_SPAN = 0.5;
/** The farthest view: this many times the whole bed. */
export const MAX_SPAN_FACTOR = 8;
/** Room round a drawing fitted to the view, as a share of its size on each side. */
export const DRAWING_MARGIN = 0.12;
/** A drawing this small against the bed (both sides) is zoomed to when it is opened or imported. */
export const SMALL_DRAWING = 0.25;

/** The box `factor` times as large (2 = zoomed out twice), `p` staying where it is on screen. */
export function zoomBox(box: ViewBox, p: Pt, factor: number): ViewBox {
    return {
        x: p.x - (p.x - box.x) * factor,
        y: p.y - (p.y - box.y) * factor,
        w: box.w * factor,
        h: box.h * factor,
    };
}

/** `factor` limited so the box stays between `MIN_SPAN` mm and `MAX_SPAN_FACTOR` beds across. */
export function limitFactor(box: ViewBox, factor: number, bedSpan: number): number {
    const span = Math.min(box.w, box.h);
    const max = Math.max(MIN_SPAN, bedSpan * MAX_SPAN_FACTOR);
    if (span * factor < MIN_SPAN) return MIN_SPAN / span;
    if (span * factor > max) return max / span;
    return factor;
}

/**
 * The view showing `b` (bed millimetres) whole, centred, on a work area of `aspect` (width /
 * height), with `margin` of its size round it on each side.
 */
export function fitBounds(b: Bounds, aspect: number, margin: number): ViewBox {
    const width = Math.max(b.maxX - b.minX, MIN_SPAN);
    const height = Math.max(b.maxY - b.minY, MIN_SPAN);
    let w = width * (1 + 2 * margin);
    let h = height * (1 + 2 * margin);
    if (aspect > 0 && Number.isFinite(aspect)) {
        if (w / h < aspect) w = h * aspect;
        else h = w / aspect;
    }
    // the world is flipped: bed y runs up, the screen's down
    const cx = (b.minX + b.maxX) / 2;
    const cy = -(b.minY + b.maxY) / 2;
    return { x: cx - w / 2, y: cy - h / 2, w, h };
}

/** The part of the bed a view shows (bed coordinates, y up). */
export function visibleBounds(box: ViewBox): Bounds {
    return { minX: box.x, maxX: box.x + box.w, minY: -(box.y + box.h), maxY: -box.y };
}

/** Whether a drawing is small enough against the bed to be zoomed to on its own. */
export function isSmallDrawing(drawing: Bounds, bed: Bounds): boolean {
    const w = drawing.maxX - drawing.minX;
    const h = drawing.maxY - drawing.minY;
    if (!(w >= 0 && h >= 0)) return false;
    return w <= (bed.maxX - bed.minX) * SMALL_DRAWING && h <= (bed.maxY - bed.minY) * SMALL_DRAWING;
}

/**
 * The grid for a scale: the finest step of 0.1 … 10 mm (1-2-5) at least `minPixels` apart on
 * screen, and the major lines every 5 of them (every 2 for a step of 0.5 or 5) — at the bed's
 * whole view that is its usual 10 mm grid, 50 mm darker.
 */
export function gridSteps(mmPerPixel: number, minPixels = 24): { minor: number; major: number } {
    const steps = [0.1, 0.2, 0.5, 1, 2, 5, 10];
    const minor = steps.find((s) => s / mmPerPixel >= minPixels) ?? 10;
    const major = minor === 0.5 || minor === 5 ? minor * 2 : minor * 5;
    return { minor, major };
}

/** The ruler's figures: every `major` mm, or the next 1-2-5 step while they would crowd. */
export function rulerStep(major: number, mmPerPixel: number, minPixels = 46): number {
    let step = major;
    while (step / mmPerPixel < minPixels) {
        const k = 10 ** Math.floor(Math.log10(step) + 1e-9);
        const m = Math.round(step / k);
        step = (m < 2 ? 2 : m < 5 ? 5 : 10) * k;
    }
    return step;
}

/** The view's scale against the whole bed fitted: "100 %", "250 %", "1 200 %". */
export function zoomPercent(fitWidth: number, width: number): string {
    const p = (fitWidth / Math.max(width, 1e-9)) * 100;
    const rounded =
        p >= 1000 ? Math.round(p / 100) * 100 : p >= 100 ? Math.round(p / 10) * 10 : Math.round(p);
    return `${rounded} %`;
}

export interface ZoomActions {
    zoomIn(): void;
    zoomOut(): void;
    fitDrawing(): void;
    fitAll(): void;
}

const ZOOM_ICONS = {
    plus: '<path d="M12 5 V19 M5 12 H19"/>',
    minus: '<path d="M5 12 H19"/>',
    // a frame's corners round a small figure
    drawing:
        '<path d="M4 9 V4 H9 M15 4 H20 V9 M20 15 V20 H15 M9 20 H4 V15"/><path d="M9.5 14.5 L12 9 L14.5 14.5 Z" fill="currentColor" fill-opacity="0.25"/>',
    // a frame's corners round the whole field
    all: '<rect x="7" y="7" width="10" height="10" rx="1" stroke-dasharray="2 1.6"/><path d="M3 8 V3 H8 M16 3 H21 V8 M21 16 V21 H16 M8 21 H3 V16"/>',
};

function zoomIcon(name: keyof typeof ZOOM_ICONS): string {
    return (
        '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" ' +
        `stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ZOOM_ICONS[name]}</svg>`
    );
}

/**
 * The column of view buttons at the work area's right edge: «+», the scale, «−», «По рисунку»
 * (the selection, or every object, filling the view) and «Вписать всё» (the whole bed).
 * Large enough for a finger; the keys are in the tooltips.
 */
export class ZoomBar {
    readonly element: HTMLElement;
    private readonly level: HTMLElement;

    constructor(actions: ZoomActions) {
        const make = (icon: keyof typeof ZOOM_ICONS, label: string, action: () => void) => {
            const b = el("button", {
                className: style.zoomButton,
                title: t(label),
                onclick: (e: MouseEvent) => {
                    e.stopPropagation();
                    action();
                },
            });
            b.setAttribute("aria-label", t(label));
            b.innerHTML = zoomIcon(icon);
            return b;
        };
        this.level = el("div", { className: style.zoomLevel, title: t("laser.zoom.level") });
        this.element = el(
            "div",
            { className: style.zoomBar },
            make("plus", "laser.zoom.in", actions.zoomIn),
            this.level,
            make("minus", "laser.zoom.out", actions.zoomOut),
            el("div", { className: style.zoomSeparator }),
            make("drawing", "laser.zoom.drawing", actions.fitDrawing),
            make("all", "laser.zoom.all", actions.fitAll),
        );
        // the work area's own pointer handling must not see a press on the bar
        this.element.addEventListener("pointerdown", (e) => e.stopPropagation());
        this.element.addEventListener("wheel", (e) => e.stopPropagation(), { passive: true });
    }

    show(percent: string) {
        if (this.level.textContent !== percent) this.level.textContent = percent;
    }
}

/**
 * Two fingers on the work area: their spread zooms, their midpoint pans. Fed with every
 * pointer's screen position; while two are down `update` says by how much to zoom and pan.
 */
export class PinchTracker {
    private readonly pointers = new Map<number, Pt>();
    private last: { distance: number; mid: Pt } | undefined;
    /** Set from a pinch's start until every finger is up: the gesture belongs to the view. */
    active = false;

    get count(): number {
        return this.pointers.size;
    }

    /** A pointer went down; true when it makes two, a pinch starting. */
    down(id: number, p: Pt): boolean {
        this.pointers.set(id, p);
        if (this.pointers.size !== 2) return false;
        this.active = true;
        this.last = this.measure();
        return true;
    }

    /** A pointer moved: the zoom factor (new box / old box) and the midpoint's move, in pixels. */
    move(id: number, p: Pt): { factor: number; mid: Pt; dx: number; dy: number } | undefined {
        if (!this.pointers.has(id)) return undefined;
        this.pointers.set(id, p);
        if (!this.active || this.pointers.size < 2 || this.last === undefined) return undefined;
        const now = this.measure();
        const factor = now.distance > 0 ? this.last.distance / now.distance : 1;
        const result = {
            factor,
            mid: now.mid,
            dx: now.mid.x - this.last.mid.x,
            dy: now.mid.y - this.last.mid.y,
        };
        this.last = now;
        return result;
    }

    /** A pointer went up (or was cancelled); the pinch lasts until the last one is up. */
    up(id: number) {
        this.pointers.delete(id);
        if (this.pointers.size < 2) this.last = undefined;
        if (this.pointers.size === 0) this.active = false;
    }

    private measure(): { distance: number; mid: Pt } {
        const [a, b] = [...this.pointers.values()];
        return {
            distance: Math.hypot(a.x - b.x, a.y - b.y),
            mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
        };
    }
}
